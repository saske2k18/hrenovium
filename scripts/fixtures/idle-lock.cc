// Compile as C++20 with the patched src directory on the include path.
// This test has no operating system calls and never locks a workstation.
#include "chrome/browser/ui/hrenovium_idle_lock.h"

namespace {
constexpr bool DisabledAndOptIn() {
  chrome::HrenoviumIdleState state;
  if (state.enabled() || state.ShouldLock(600000, 1)) return false;
  state.Update(-5, 600000);
  if (state.enabled()) return false;
  state.Update(1, 600000);
  if (state.enabled()) return false;
  state.Update(5, 600000);
  if (!state.enabled() || state.ShouldLock(600000, 1)) return false;
  if (state.ShouldLock(899999, 1) || !state.ShouldLock(900000, 1))
    return false;
  if (state.ShouldLock(1300000, 1)) return false;
  if (state.ShouldLock(1300001, 1300000)) return false;
  state.Update(0, 1300002);
  return !state.ShouldLock(4000000, 1300000) && !state.enabled();
}

constexpr bool MovingInput() {
  chrome::HrenoviumIdleState state;
  state.Update(15, 1);
  if (state.ShouldLock(1, 1)) return false;
  if (state.ShouldLock(899999, 899998)) return false;
  if (state.ShouldLock(1700000, 81)) return false;
  if (state.ShouldLock(2599999, 81)) return false;
  if (!state.ShouldLock(2600000, 81)) return false;
  state.RetryAfterDelay(2600000);
  if (state.ShouldLock(2600001, 81)) return false;
  return state.ShouldLock(3500000, 81);
}

constexpr bool TickWrap() {
  chrome::HrenoviumIdleState state;
  state.Update(30, 0xfffffff0u);
  if (state.ShouldLock(0xfffffff0u, 0xffffffc0u)) return false;
  if (state.ShouldLock(0x100000000ull, 0xffffffc0u)) return false;
  if (!state.ShouldLock(0x100000000ull + 1800000, 0xffffffc0u))
    return false;
  state.Update(60, 0x100000000ull + 1800001);
  if (state.ShouldLock(0x100000000ull + 1900000, 3)) return false;
  return state.ShouldLock(0x100000000ull + 5500000, 3);
}
static_assert(DisabledAndOptIn());
static_assert(MovingInput());
static_assert(TickWrap());
}  // namespace
