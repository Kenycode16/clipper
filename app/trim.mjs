export function trimErrors(start, end, duration) {
  const startInvalid = !(start >= 0 && start <= duration);
  const endInvalid = !(end >= 0 && end <= duration);
  const minimum = Math.min(0.25, duration);
  const tooShort = !startInvalid && !endInvalid && end - start < minimum - 1e-6;
  return { startInvalid: startInvalid || tooShort, endInvalid: endInvalid || tooShort };
}
