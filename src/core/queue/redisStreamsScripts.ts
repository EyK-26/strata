// Atomic Redis protocol scripts. Callers depend on the key and ARGV order. `allow-oom` lets them
// write at the memory limit of Redis: a full queue only empties through them.
const CREATE_GROUP = `#!lua flags=allow-oom
return redis.call('XGROUP', 'CREATE', KEYS[1], ARGV[1], '0', 'MKSTREAM')
`;

const SCHEDULE_RETRY = `#!lua flags=allow-oom
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if #pending == 0 or pending[1][2] ~= ARGV[3] or tonumber(pending[1][3]) >= tonumber(ARGV[4]) then return 0 end
local kind = redis.call('TYPE', KEYS[2]).ok
if kind ~= 'none' and kind ~= 'zset' then return redis.error_reply('Invalid stream retry key type') end
local now = redis.call('TIME')
local due = tonumber(now[1])*1000 + math.floor(tonumber(now[2])/1000) + tonumber(ARGV[5])
redis.call('ZADD', KEYS[2], due, ARGV[6])
redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
redis.call('XDEL', KEYS[1], ARGV[2])
if #redis.call('XPENDING', KEYS[1], ARGV[1], '-', '+', 1, ARGV[3]) == 0 then redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[3]) end
return 1
`;

const POLL_STREAM_PRIORITIES = `#!lua flags=allow-oom
local group = ARGV[1]
local owner = ARGV[2]
local visibility = ARGV[3]
local function payloadOf(fields)
  for index = 1, #fields, 2 do
    if fields[index] == 'payload' and type(fields[index + 1]) == 'string' then return fields[index + 1] end
  end
  return ''
end
local cursors = {}
for i = 1, #KEYS / 2 do cursors[i] = ARGV[3 + i] end
for i = 1, #KEYS / 2 do
  local stream = KEYS[(i - 1) * 2 + 1]
  local retries = KEYS[(i - 1) * 2 + 2]
  local cursor = ARGV[3 + i]
  local streamKind = redis.call('TYPE', stream).ok
  local retryKind = redis.call('TYPE', retries).ok
  if streamKind ~= 'none' and streamKind ~= 'stream' then return redis.error_reply('Invalid stream retry promotion key type') end
  if retryKind ~= 'none' and retryKind ~= 'zset' then return redis.error_reply('Invalid stream retry promotion key type') end
  if streamKind == 'stream' then
    local now = redis.call('TIME')
    local due = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
    local ready = redis.call('ZRANGE', retries, '-inf', due, 'BYSCORE', 'LIMIT', 0, 100)
    for _, payload in ipairs(ready) do
      redis.call('XADD', stream, '*', 'payload', payload)
      redis.call('ZREM', retries, payload)
    end
    local window = redis.call('XPENDING', stream, group, cursor, '+', 10)
    local claimed = redis.call('XAUTOCLAIM', stream, group, owner, visibility, cursor, 'COUNT', 1)
    for _, entry in ipairs(window) do
      if entry[2] ~= owner and #redis.call('XPENDING', stream, group, '-', '+', 1, entry[2]) == 0 then
        redis.call('XGROUP', 'DELCONSUMER', stream, group, entry[2])
      end
    end
    if #redis.call('XPENDING', stream, group, '-', '+', 1, owner) == 0 then
      redis.call('XGROUP', 'DELCONSUMER', stream, group, owner)
    end
    cursors[i] = claimed[1]
    if #claimed[2] > 0 then
      local id = claimed[2][1][1]
      local pending = redis.call('XPENDING', stream, group, id, id, 1)
      return {'1', tostring(i), id, payloadOf(claimed[2][1][2]), pending[1][4], unpack(cursors)}
    end
    local fresh = redis.call('XREADGROUP', 'GROUP', group, owner, 'COUNT', 1, 'STREAMS', stream, '>')
    if not fresh and #redis.call('XPENDING', stream, group, '-', '+', 1, owner) == 0 then
      redis.call('XGROUP', 'DELCONSUMER', stream, group, owner)
    end
    if fresh and #fresh > 0 and #fresh[1][2] > 0 then
      return {'1', tostring(i), fresh[1][2][1][1], payloadOf(fresh[1][2][1][2]), 1, unpack(cursors)}
    end
  end
end
return {'0', unpack(cursors)}
`;

const UPDATE_STREAM = `#!lua flags=allow-oom
local pending = redis.call('XPENDING', KEYS[1], ARGV[1], ARGV[2], ARGV[2], 1)
if #pending == 0 or pending[1][2] ~= ARGV[3] or tonumber(pending[1][3]) >= tonumber(ARGV[4]) then return 0 end
if ARGV[5] == 'renew' then
  local claimed = redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[3], 0, ARGV[2], 'JUSTID')
  return #claimed
end
if ARGV[5] == 'uncount' or ARGV[5] == 'return' then
  local idle = ARGV[5] == 'return' and ARGV[4] or 0
  local claimed = redis.call('XCLAIM', KEYS[1], ARGV[1], ARGV[3], 0, ARGV[2], 'IDLE', idle, 'RETRYCOUNT', pending[1][4] - 1, 'JUSTID')
  return #claimed
end
if ARGV[5] == 'quarantine' then
  local minDeliveries = tonumber(ARGV[8])
  if minDeliveries and pending[1][4] < minDeliveries then return 0 end
  local kind = redis.call('TYPE', KEYS[2]).ok
  if kind ~= 'none' and kind ~= 'stream' then return redis.error_reply('Invalid stream quarantine key type') end
  redis.call('XADD', KEYS[2], '*', 'sourceId', ARGV[2], 'payload', ARGV[6], 'reason', ARGV[7])
end
local acknowledged = redis.call('XACK', KEYS[1], ARGV[1], ARGV[2])
if acknowledged == 1 then redis.call('XDEL', KEYS[1], ARGV[2]) end
if #redis.call('XPENDING', KEYS[1], ARGV[1], '-', '+', 1, ARGV[3]) == 0 then redis.call('XGROUP', 'DELCONSUMER', KEYS[1], ARGV[1], ARGV[3]) end
return acknowledged
`;

export { CREATE_GROUP, POLL_STREAM_PRIORITIES, SCHEDULE_RETRY, UPDATE_STREAM };
