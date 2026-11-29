-- CertiFried Studio bridge for BizHawk (Studio 0.2.22).
-- Load it in BizHawk: Tools, Lua Console, Script, Open Script, then pick this file.
-- It talks only to CertiFried Studio on this PC (127.0.0.1). Turn the bridge on in Studio first (Games tab, BizHawk); the port
-- there must match PORT below. Older BizHawk versions need the address on the command line instead:
--   EmuHawk.exe --socket_ip=127.0.0.1 --socket_port=43390
-- Studio sends one command at a time: pause, reset, save_state, load_state, load_slot N, slot_up, slot_down, message TEXT,
-- screenshot, fast_forward, mute, read ADDRESS COUNT, write ADDRESS BYTES... (hex). This script answers "ok", "err ..." or
-- "read ADDRESS b1 b2 ...". It never sends anything else.

local PORT = 43390
local POLL_EVERY = 6        -- frames between two "anything for me?" questions
local slot = 1
local fast = false

if comm.socketServerSetIp then pcall(comm.socketServerSetIp, "127.0.0.1") end
if comm.socketServerSetPort then pcall(comm.socketServerSetPort, PORT) end
if comm.socketServerSetTimeout then pcall(comm.socketServerSetTimeout, 50) end

local function unframe(s)
  local n, rest = string.match(s or "", "^(%d+) (.*)$")
  if n and tonumber(n) == #rest then return rest end
  return s or ""
end

local function words(s)
  local t = {}
  for w in string.gmatch(s, "%S+") do t[#t + 1] = w end
  return t
end

local function handle(cmd)
  local w = words(cmd)
  local c = w[1]
  if c == "pause" then
    if client.ispaused() then client.unpause() else client.pause() end
  elseif c == "reset" then client.reboot_core()
  elseif c == "save_state" then savestate.saveslot(slot)
  elseif c == "load_state" then savestate.loadslot(slot)
  elseif c == "load_slot" then slot = tonumber(w[2]) or slot; savestate.loadslot(slot)
  elseif c == "slot_up" then slot = (slot + 1) % 10
  elseif c == "slot_down" then slot = (slot + 9) % 10
  elseif c == "message" then gui.addmessage(string.sub(cmd, 9))
  elseif c == "screenshot" then client.screenshot()
  elseif c == "fast_forward" then fast = not fast; client.speedmode(fast and 400 or 100)
  elseif c == "mute" then client.SetSoundOn(not client.GetSoundOn())
  elseif c == "frame_advance" then
    -- nothing to do here: the loop below advances frames while the game runs
  elseif c == "read" then
    local addr, n = tonumber(w[2], 16), tonumber(w[3]) or 1
    local out = { "read", w[2] }
    for i = 0, n - 1 do out[#out + 1] = string.format("%02X", memory.read_u8(addr + i)) end
    return table.concat(out, " ")
  elseif c == "write" then
    local addr = tonumber(w[2], 16)
    for i = 3, #w do memory.write_u8(addr + i - 3, tonumber(w[i], 16)) end
  else
    return "err unknown command"
  end
  return "ok"
end

console.log("CertiFried Studio bridge: talking to 127.0.0.1:" .. PORT)
local frames = 0
while true do
  frames = frames + 1
  if frames % POLL_EVERY == 0 then
    local sent = pcall(comm.socketServerSend, "poll")
    if sent then
      local got, reply = pcall(comm.socketServerResponse)
      if got and reply and reply ~= "" then
        local cmd = unframe(reply)
        if cmd ~= "none" then
          local ok, answer = pcall(handle, cmd)
          pcall(comm.socketServerSend, ok and answer or ("err " .. tostring(answer)))
        end
      end
    end
  end
  if client.ispaused() then emu.yield() else emu.frameadvance() end
end
