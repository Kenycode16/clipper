// Presentation only. The editor and exports work independently of Motion.
import "./vendor/motion.js";

const { animate, stagger, hover, press } = globalThis.Motion;
const $ = id => document.getElementById(id);
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const spring = { type: "spring", stiffness: 310, damping: 29 };
const activeAnimations = new Set();

function move(target, keyframes, options = {}) {
  if (reducedMotion.matches) return;
  const animation = animate(target, keyframes, { ...spring, ...options });
  activeAnimations.add(animation);
  animation.then(() => activeAnimations.delete(animation));
  return animation;
}

// The media query is observed, not just sampled at startup.
reducedMotion.addEventListener("change", () => {
  if (!reducedMotion.matches) return;
  activeAnimations.forEach(animation => animation.complete());
  activeAnimations.clear();
  // Finishing a hover/press spring ends at its active pose. Reset those poses
  // immediately so switching the preference mid-gesture cannot leave one stuck.
  animate(".button, .rail-link, .logo", { y: 0, scale: 1 }, { duration: 0 });
  animate(".upload-orbit", { y: 0, rotate: 0 }, { duration: 0 });
});

move("[data-entrance]", { opacity: [0, 1], y: [15, 0] }, { delay: stagger(.065), stiffness: 200, damping: 26 });
move(".ribbon-art", { opacity: [.25, .9], rotate: [-8, 0], scale: [.91, 1] }, { duration: 1.35, type: "tween", ease: [.16, 1, .3, 1] });
hover(".button, .rail-link, .logo", element => {
  if (element.matches(":disabled")) return;
  move(element, { y: -1.5 }, { stiffness: 450 });
  return () => move(element, { y: 0 });
});
press(".button", element => {
  if (element.matches(":disabled")) return;
  move(element, { scale: .97 }, { stiffness: 550 });
  return () => move(element, { scale: 1 });
});
hover("#drop", () => {
  move(".upload-orbit", { y: -4, rotate: -5 });
  return () => move(".upload-orbit", { y: 0, rotate: 0 });
});

const guide = $("guide");
document.querySelectorAll(".help-trigger").forEach(button => button.addEventListener("click", () => {
  guide.showModal();
  move(guide, { opacity: [0, 1], y: [18, 0], scale: [.98, 1] });
}));
for (const id of ["close-guide", "guide-done"]) $(id).addEventListener("click", () => guide.close());
guide.addEventListener("click", event => {
  const bounds = guide.getBoundingClientRect();
  if (event.target === guide && (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)) guide.close();
});

const navLinks = document.querySelectorAll(".rail-links a");
navLinks.forEach(link => link.addEventListener("click", () => {
  navLinks.forEach(item => {
    item.classList.toggle("active", item === link);
    if (item === link) item.setAttribute("aria-current", "location");
    else item.removeAttribute("aria-current");
  });
}));

let previousCount = 0;
let previousSelection = "";
const clipObserver = new MutationObserver(() => {
  const buttons = $("clips").querySelectorAll("button");
  $("clip-count").textContent = buttons.length;
  const selection = $("clips").querySelector('[aria-pressed="true"]');
  const selectionKey = selection?.querySelector("span")?.textContent ?? "";
  if (buttons.length > previousCount) {
    move([...buttons].slice(previousCount), { opacity: [0, 1], x: [-10, 0] }, { delay: stagger(.04) });
  }
  if (selectionKey && selectionKey !== previousSelection) {
    move(".portrait", { opacity: [.7, 1], scale: [.985, 1] });
    move(".timeline-region", { scaleY: [.8, 1] });
  }
  previousCount = buttons.length;
  previousSelection = selectionKey;
  updateTimeline();
});
clipObserver.observe($("clips"), { childList: true });

function updateTimeline() {
  const ready = !$("preview").hidden;
  const start = Number($("scrub").min);
  const end = Number($("scrub").max);
  const duration = end - start;
  $("timeline-track").classList.toggle("ready", ready);
  $("timeline-empty").hidden = ready;
  $("clip-duration").textContent = ready && duration > 0 ? `${duration.toFixed(1)}s` : "—";
  $("timeline-title").textContent = ready ? $("title").value || "Untitled clip" : "Your next great clip";
  const progress = ready && duration > 0 ? Math.max(0, Math.min(1, ($("video").currentTime - start) / duration)) : 0;
  $("timeline-playhead").style.left = `${progress * 100}%`;
  $("timeline-track").classList.toggle("invalid", ready && $("scrub").disabled);
}

// Use the browser's media clock; do not create another animation-frame loop.
for (const event of ["timeupdate", "seeking", "seeked", "pause", "loadedmetadata", "emptied"]) $("video").addEventListener(event, updateTimeline);
for (const id of ["start", "end", "title"]) $(id).addEventListener("input", updateTimeline);
$("file").addEventListener("change", () => {
  $("session-name").textContent = $("filename").textContent;
});
new MutationObserver(() => {
  $("session-name").textContent = $("filename").textContent;
}).observe($("filename"), { childList: true });
new MutationObserver(updateTimeline).observe($("scrub"), { attributes: true, attributeFilter: ["disabled"] });

// The decorative clip region doubles as a pointer scrub surface. The native
// range below remains the keyboard/screen-reader control for the same action.
const track = $("timeline-track");
function scrubAt(event) {
  if ($("scrub").disabled || $("playback").hidden) return;
  const bounds = track.getBoundingClientRect();
  const fraction = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
  const start = Number($("scrub").min);
  $("scrub").value = start + fraction * (Number($("scrub").max) - start);
  $("scrub").dispatchEvent(new Event("input", { bubbles: true }));
  updateTimeline();
}
track.addEventListener("pointerdown", event => {
  if (event.button !== 0 || $("scrub").disabled || $("playback").hidden) return;
  // Do not let the clip title start a native text selection/drag and cancel
  // pointer capture partway through a scrub gesture.
  event.preventDefault();
  track.setPointerCapture(event.pointerId);
  scrubAt(event);
});
track.addEventListener("dragstart", event => event.preventDefault());
track.addEventListener("pointermove", event => {
  if (track.hasPointerCapture(event.pointerId)) scrubAt(event);
});
