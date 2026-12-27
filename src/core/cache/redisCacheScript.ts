// Entries and leases have independent TTLs. An invalidated entry is deleted by the first operation
// that may write and reads it, so that callers waiting for its refill are not sent its payload.
// An entry is a hash of `meta`, `token` and `payload`. The payload never passes through here
// on a read: the store takes it beside the script and accepts it only under the same token.
const CACHE_SCRIPT = `
local r = cjson.decode(ARGV[1])
local root, data, lease = KEYS[1], KEYS[2], KEYS[3]
local function kind(key, expected)
  local actual = redis.call('TYPE', key).ok
  if actual ~= 'none' and actual ~= (expected or 'string') then error('Unexpected cache key type') end
end
kind(root)
kind(data, 'hash')
kind(lease)
for _, key in ipairs(r.scopes) do kind(key) end
local function response(value) return cjson.encode(value) end
local function current(value)
  if redis.call('GET', root) ~= value.root then return false end
  for key, token in pairs(value.generations) do
    kind(key)
    if redis.call('GET', key) ~= token then return false end
  end
  return true
end
local function carries(stored, requested)
  local has = {}
  for _, tag in ipairs(stored) do has[tag] = true end
  for _, tag in ipairs(requested) do if not has[tag] then return false end end
  return true
end
local function read()
  local stored = redis.call('HMGET', data, 'meta', 'token')
  if not stored[1] or not stored[2] or redis.call('HEXISTS', data, 'payload') == 0 then return nil end
  local value = cjson.decode(stored[1])
  if not current(value) then
    if r.op ~= 'get' then redis.call('DEL', data) end
    return nil
  end
  -- An entry that only lacks a requested tag stays readable for other callers.
  if not carries(value.tags, r.tags) then return nil end
  value.token = stored[2]
  return value
end
local function extend(key, duration)
  local ttl = redis.call('PTTL', key)
  if ttl >= 0 and ttl < duration then redis.call('PEXPIRE', key, duration) end
end
local function snapshot(scopes, duration)
  redis.call('SET', root, r.owner, 'NX')
  local generations = {}
  for _, key in ipairs(scopes) do
    kind(key)
    redis.call('SET', key, r.owner, 'NX', 'PX', duration)
    extend(key, duration)
    generations[key] = redis.call('GET', key)
  end
  return {root=redis.call('GET', root), generations=generations}
end
local function write(payload, tags, state)
  if r.ttlMs <= 0 then redis.call('DEL', data); return end
  for key, _ in pairs(state.generations) do extend(key, r.ttlMs) end
  redis.call('HSET', data, 'token', r.owner, 'payload', payload,
    'meta', cjson.encode({tags=tags, root=state.root, generations=state.generations}))
  redis.call('PEXPIRE', data, r.ttlMs)
end
if r.op == 'get' then
  local value = read()
  return response(value and {kind='value', token=value.token} or {kind='missing'})
elseif r.op == 'clear' then
  redis.call('SET', root, r.owner)
  return response({})
elseif r.op == 'tags' or r.op == 'prefix' then
  -- No traversal or tombstone allocation for a scope never written.
  for _, key in ipairs(r.scopes) do
    if redis.call('EXISTS', key) == 1 then redis.call('SET', key, r.owner, 'KEEPTTL') end
  end
  return response({})
elseif r.op == 'invalidate' then
  local present = read() ~= nil
  redis.call('DEL', data, lease)
  return response({removed=present and 1 or 0})
elseif r.op == 'set' then
  if r.ttlMs <= 0 then
    redis.call('DEL', data, lease)
    return response({written=true})
  end
  write(ARGV[2], r.tags, snapshot(r.scopes, math.max(r.ttlMs, r.fillTimeoutMs + r.leaseMs)))
  redis.call('DEL', lease)
  return response({written=true})
elseif r.op == 'claim' then
  local value = read()
  if value and (not r.staleMs or #value.tags~=#r.tags or redis.call('PTTL',data)>r.staleMs) then
    return response({kind='value', token=value.token})
  end
  local raw = redis.call('GET', lease)
  local tags, scopes = r.tags, r.scopes
  if raw then
    local previous = cjson.decode(raw)
    if current(previous) then
      if value then return response({kind='value', token=value.token}) end
      if carries(previous.tags, tags) then return response({kind='wait'}) end
      local seen, merged = {}, {}
      for _, list in ipairs({previous.tags, tags}) do
        for _, tag in ipairs(list) do
          if not seen[tag] then seen[tag]=true; table.insert(merged, tag) end
        end
      end
      if #merged > r.maxTags then return response({kind='bypass'}) end
      tags = merged
      local known = {}
      for _, key in ipairs(scopes) do known[key]=true end
      for key, _ in pairs(previous.generations) do
        if not known[key] then table.insert(scopes, key) end
      end
    end
  end
  local state = snapshot(scopes, r.fillTimeoutMs + r.leaseMs)
  state.owner, state.tags = r.owner, tags
  local time = redis.call('TIME')
  state.deadline = tonumber(time[1])*1000 + math.floor(tonumber(time[2])/1000) + r.fillTimeoutMs
  redis.call('SET', lease, cjson.encode(state), 'PX', r.leaseMs)
  return response({kind='owner', token=value and value.token})
elseif r.op == 'renew' or r.op == 'publish' or r.op == 'release' then
  local raw = redis.call('GET', lease)
  if not raw then return response({owned=false}) end
  local state = cjson.decode(raw)
  if state.owner ~= r.owner then return response({owned=false}) end
  if r.op == 'release' then
    redis.call('DEL', lease)
    return response({owned=true})
  end
  if not current(state) then
    redis.call('DEL', lease)
    return response({owned=false})
  end
  local time = redis.call('TIME')
  local remaining = state.deadline - (tonumber(time[1])*1000 + math.floor(tonumber(time[2])/1000))
  if remaining <= 0 then
    redis.call('DEL', lease)
    return response({owned=false})
  end
  if r.op == 'renew' then
    redis.call('PEXPIRE', lease, math.min(remaining, r.leaseMs))
  else
    write(ARGV[2], state.tags, state)
    redis.call('DEL', lease)
  end
  return response({owned=true})
end
return redis.error_reply('Unknown cache operation')
`;

export { CACHE_SCRIPT };
