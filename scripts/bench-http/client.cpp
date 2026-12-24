// Linux loopback HTTP/1.1 driver. Each socket has at most one outstanding
// request. Scheduled arrivals continue while every socket is occupied.
#include <algorithm>
#include <arpa/inet.h>
#include <cerrno>
#include <chrono>
#include <cmath>
#include <cstring>
#include <iostream>
#include <netinet/tcp.h>
#include <numeric>
#include <poll.h>
#include <stdexcept>
#include <string>
#include <unistd.h>
#include <vector>

using namespace std;
using Ns = long long;
constexpr Ns second = 1'000'000'000;

Ns now() {
  return chrono::duration_cast<chrono::nanoseconds>(chrono::steady_clock::now().time_since_epoch())
      .count();
}
void require(bool ok, const char *message) {
  if (!ok)
    throw runtime_error(message);
}

struct Message {
  string request, expected;
};

Message message(int port, string path, int number) {
  const auto id = to_string(number);
  string body, expected = R"({"ok":true})";
  if (path.ends_with("/:id")) {
    path.replace(path.size() - 3, 3, id);
    expected = "{\"id\":\"" + id + "\"}";
  } else if (path == "/api/v1/echo") {
    expected = body = "{\"id\":" + id + ",\"name\":\"Ada\"}";
  }
  string request = (body.empty() ? "GET " : "POST ") + path +
                   " HTTP/1.1\r\nHost: 127.0.0.1:" + to_string(port) +
                   "\r\nAccept: application/json\r\nConnection: keep-alive\r\n";
  if (!body.empty())
    request +=
        "Content-Type: application/json\r\nContent-Length: " + to_string(body.size()) + "\r\n";
  return {request + "\r\n" + body, expected};
}

struct Socket {
  char data[8192];
  size_t used = 0;
  int sample = 0;
  Ns scheduled = 0, issued = 0;

  bool complete(int fd, const string &expected) {
    const auto count = recv(fd, data + used, sizeof(data) - used - 1, 0);
    require(count > 0, "truncated or oversized response");
    used += count;
    data[used] = 0;
    auto end = strstr(data, "\r\n\r\n");
    if (!end)
      return false;
    auto length = strcasestr(data, "\r\nContent-Length:");
    require(length && length < end && strncmp(data, "HTTP/1.1 200 ", 13) == 0, "status or framing");
    require(atoi(length + 17) == int(expected.size()), "length mismatch");
    const auto total = (end + 4 - data) + expected.size();
    if (used < total)
      return false;
    require(used == total && string_view(end + 4, expected.size()) == expected, "payload mismatch");
    used = 0;
    return true;
  }
};

int connectLocal(int port) {
  int fd = socket(AF_INET, SOCK_STREAM, 0), one = 1;
  require(fd >= 0 && setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one)) == 0, "TCP setup");
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_port = htons(port);
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  require(connect(fd, reinterpret_cast<sockaddr *>(&address), sizeof(address)) == 0, "connect");
  return fd;
}

double percentile(const vector<Ns> &sorted, double rank) {
  return sorted.at(ceil(sorted.size() * rank) - 1) / 1e6;
}

int main(int argc, char **argv) {
  require(argc == 6, "client PORT PATH CONNECTIONS MS RATE");
  const int port = stoi(argv[1]), connections = stoi(argv[3]), ms = stoi(argv[4]),
            rate = stoi(argv[5]);
  require(port > 0 && port <= 65535 && connections > 0 && connections <= 256 && ms > 0 &&
              ms <= 30000 && rate >= 0 && rate <= 100000,
          "invalid workload");
  vector<Message> messages;
  for (int i = 10; i < 100; i++)
    messages.push_back(message(port, argv[2], i));

  vector<Socket> sockets(connections);
  vector<pollfd> pollset;
  vector<int> available;
  for (int i = 0; i < connections; i++) {
    pollset.push_back({connectLocal(port), POLLIN, 0});
    available.push_back(i);
  }

  vector<Ns> latency, postSend, delay;
  int sent = 0, peak = 0;
  const Ns start = now(), end = start + ms * 1'000'000LL;
  Ns next = start;
  while (true) {
    const auto current = now();
    require(current < end + 10 * second, "response timeout");
    while (!available.empty() && (rate ? next < end && next <= current : current < end)) {
      int index = available.back();
      available.pop_back();
      auto &state = sockets[index];
      state.sample = sent % messages.size();
      const auto &request = messages[state.sample].request;
      state.issued = now();
      state.scheduled = rate ? next : state.issued;
      require(send(pollset[index].fd, request.data(), request.size(), MSG_NOSIGNAL) ==
                  ssize_t(request.size()),
              "send");
      sent++;
      if (rate)
        next = start + sent * second / rate;
    }
    peak = max(peak, connections - int(available.size()));
    if (int(available.size()) == connections && (!rate || next >= end))
      break;
    const auto wait = rate && !available.empty() && next < end ? max(0LL, next - now()) : second;
    timespec timeout{wait / second, wait % second};
    int ready = ppoll(pollset.data(), pollset.size(), &timeout, nullptr);
    if (ready < 0 && errno == EINTR)
      continue;
    require(ready >= 0, "poll");
    for (int i = 0; i < connections && ready; i++) {
      if (!pollset[i].revents)
        continue;
      ready--;
      auto &state = sockets[i];
      if (!state.complete(pollset[i].fd, messages[state.sample].expected))
        continue;
      auto done = now();
      latency.push_back(done - state.scheduled);
      postSend.push_back(done - state.issued);
      delay.push_back(state.issued - state.scheduled);
      available.push_back(i);
    }
  }
  const auto elapsed = now() - start;
  for (auto &peer : pollset)
    close(peer.fd);
  require(sent > 0 && int(latency.size()) == sent, "missing responses");
  for (auto samples : {&latency, &postSend, &delay})
    sort(samples->begin(), samples->end());
  // Integrate the count of outstanding requests over the complete timed run.
  const double busy = accumulate(postSend.begin(), postSend.end(), 0.0) / elapsed;
  cout << "{\"n\":" << sent << ",\"rps\":" << double(sent) * second / elapsed
       << ",\"p50\":" << percentile(latency, .50) << ",\"p95\":" << percentile(latency, .95)
       << ",\"p99\":" << percentile(latency, .99) << ",\"sent95\":" << percentile(postSend, .95)
       << ",\"sent99\":" << percentile(postSend, .99) << ",\"delay95\":" << percentile(delay, .95)
       << ",\"delay99\":" << percentile(delay, .99) << ",\"peak\":" << peak
       << ",\"mean_busy\":" << busy << "}\n";
}
