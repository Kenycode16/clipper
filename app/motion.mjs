// Presentation only: the editor remains usable if GSAP is unavailable.
const gsap = globalThis.gsap;
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');

if (gsap) {
  const context = gsap.matchMedia();
  context.add('(prefers-reduced-motion: no-preference)', () => {
    const intro = gsap.timeline({ defaults: { ease: 'power3.out' } });
    intro.from('.brand, .privacy, .workspace-label', { y: -12, opacity: 0, duration: .65, stagger: .06 })
      .from('.eyebrow', { x: -18, opacity: 0, duration: .5 }, '-=.35')
      .from('.headline-line', { y: 35, skewY: 3, opacity: 0, duration: .85, stagger: .12 }, '-=.3')
      .from('.intro-description, .signal-art', { y: 12, opacity: 0, duration: .7, stagger: .08 }, '-=.55')
      .from('.panel', { y: 25, opacity: 0, duration: .7, stagger: .1 }, '-=.45');

    gsap.to('.waveform i', { scaleY: .22, duration: .65, stagger: { each: .035, repeat: -1, yoyo: true }, ease: 'sine.inOut' });
    gsap.to('.signal-orbit', { rotationZ: '+=35', duration: 8, repeat: -1, yoyo: true, ease: 'sine.inOut' });
  });

  // Only new rows animate; typing a title must not replay the entire shortlist.
  let previousCount = 0;
  const clips = document.getElementById('clips');
  new MutationObserver(() => {
    const rows = [...clips.children];
    if (!motionPreference.matches && rows.length > previousCount) {
      gsap.from(rows.slice(previousCount), { x: -12, opacity: 0, duration: .4, stagger: .07, ease: 'power2.out' });
    }
    previousCount = rows.length;
  }).observe(clips, { childList: true });

  const upload = document.getElementById('drop');
  upload.addEventListener('pointerenter', () => {
    if (!motionPreference.matches) gsap.to('.upload-orbit', { y: -4, rotation: -8, duration: .3, ease: 'power2.out' });
  });
  upload.addEventListener('pointerleave', () => gsap.to('.upload-orbit', { y: 0, rotation: 0, duration: motionPreference.matches ? 0 : .4 }));

  // Avoid spending animation work while the studio is in a background tab.
  const syncVisibility = () => document.hidden ? gsap.globalTimeline.pause() : gsap.globalTimeline.resume();
  document.addEventListener('visibilitychange', syncVisibility);
  syncVisibility();
}
