# Venice Unleashed on the OnePlus Open: where the time goes (2026-12-23)

VU build 21102, Proton Experimental ARM64 (experimental-11.0-20261209), server "UKF VU New Maps", 16 mods.

## In game
32-39 fps at 2358x945 (menu ~50). GPU at 99 % of its 680 MHz maximum; the CPU held at 1.46 / 1.79 / 1.59 GHz by the
phone's heat control (hardware 2.0 / 2.8 / 3.19), cores at 86-92 C. VU ~3.2 cores, everything else ~2.7. With home in
front and memory exhausted: 10-14 fps.

## The freeze after connecting: FEX's 128 MB code buffer
- Every mod takes ~3.1 s, whatever its size: 16 mods = 52 s (screen off, one run; 55 s in the user's own session).
- During it a fresh 128 MB translated-code buffer fills about every 3 s (smaps, sampled every 1.5 s). A full buffer
  makes FEX drop all translated code and start again, so each mod translates VU's script engine from scratch.
- Main thread while mods load (simpleperf, 10 s): 44 % libwow64fex.dll (the translator), 28 % unnamed memory (mostly
  the game's own translated code), 14 % kernel.
- 19-21 old buffers stay allocated (~2.4 GB, partly swapped): threads that translate nothing keep their reference.
- `FEX_MULTIBLOCK=0`: 121 s instead of 52. Not an option.
- The limit is `MAX_CODE_SIZE` in `FEXCore/Source/Interface/Core/SharedCodeBufferManager.cpp`, no setting for it. Its
  comment ("longer jumps") is outdated: `Arm64JITCore::ExitFunctionLink` links targets out of a branch's range through
  the block's jump thunk already.

## The change to test (built, NOT yet run)
`MAX_CODE_SIZE` 512 MB, and the first full buffer goes straight to it instead of 16 -> 32 -> 64 -> 128 (each step drops
everything). Built from FEX 307d89532 with llvm-mingw 20261202 (`toolchain_mingw.cmake`,
`-DMINGW_TRIPLE=aarch64-w64-mingw32 -DBUILD_TESTING=False -DENABLE_LTO=False -DOVERRIDE_VERSION=<own>`; the version is
the disk cache's key, so it must differ from Proton's). Target `wow64fex`.

Per game, Proton untouched: `HKLM\Software\Microsoft\Wow64\x86` in the prefix names the DLL (`libwow64fex_powos.dll`), and
`WINEDLLPATH=<dir>` holds `aarch64-windows/libwow64fex_powos.dll` + `aarch64-unix/libwow64fex_powos.so` (Proton's own .so).

To measure: mod time, number of buffers, VmRSS + swap, fps before/after; that it is stable for a whole round.

## Still open
- Old buffers kept by idle threads (matters less with one big buffer).
- Frames are composited, not scanned out directly ("not-fullscreen" in KWin's log).
- Started with the screen off, KWin's first buffer is 20x7 and the window stays black.
