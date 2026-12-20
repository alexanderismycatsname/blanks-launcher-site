// Draws the engraved, swirling-orb backdrop: overlapping discs of broken
// concentric strokes, a few lit "moons", and a big vortex around the PLAY moon.
// Static: drawn once per resize, so it costs nothing while a game runs.

(() => {
  const canvas = document.getElementById("swirls");
  const ctx = canvas.getContext("2d");
  const INK = "#f2efe8";

  // Seeded RNG so the pattern stays the same on every visit and resize.
  function rng(seed) {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // One disc of broken rings. density: rings per pixel of radius; bright: 0..1.
  function swirlOrb(rand, x, y, radius, { inner = 0, gap = 4, bright = 0.55, arcs = 5 } = {}) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, radius + 2, 0, Math.PI * 2);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.lineCap = "round";
    ctx.strokeStyle = INK;

    for (let r = Math.max(inner, 2); r < radius; r += gap * (0.75 + rand() * 0.5)) {
      // Rings fade toward the rim, like the engraving's falloff.
      const fade = 1 - (r / radius) ** 2 * 0.55;
      const count = Math.max(2, Math.round(arcs * (0.6 + r / radius)));
      for (let i = 0; i < count; i++) {
        const start = rand() * Math.PI * 2;
        const len = (0.25 + rand() * 1.1) * Math.min(1, 40 / r + 0.35);
        ctx.globalAlpha = Math.min(1, bright * fade * (0.45 + rand() * 0.75));
        ctx.lineWidth = 0.6 + rand() * 1.3;
        ctx.beginPath();
        ctx.arc(x, y, r, start, start + len);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // A lit moon: white disc with dark engraved rings around its edge.
  function litOrb(rand, x, y, radius) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = INK;
    ctx.globalAlpha = 0.92;
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.lineCap = "round";
    ctx.strokeStyle = "#000";
    for (let r = radius * 0.45; r < radius; r += 2.4 + rand() * 2) {
      const depth = (r - radius * 0.45) / (radius * 0.55);
      const count = 2 + Math.round(depth * 6);
      for (let i = 0; i < count; i++) {
        const start = rand() * Math.PI * 2;
        ctx.globalAlpha = 0.15 + depth * 0.6 * rand();
        ctx.lineWidth = 0.5 + depth * 1.4 * rand();
        ctx.beginPath();
        ctx.arc(x, y, r, start, start + 0.3 + rand() * 1.2);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function moonCenter() {
    const moon = document.getElementById("launchBtn");
    const rect = moon && moon.offsetParent ? moon.getBoundingClientRect() : null;
    if (rect && rect.width) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, r: rect.width / 2 };
    return { x: innerWidth / 2, y: innerHeight * 0.55, r: Math.min(innerWidth, innerHeight) * 0.12 };
  }

  function draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = innerWidth;
    const h = innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, w, h);

    const rand = rng(20261218);
    const moon = moonCenter();

    // Background field: a jittered grid of overlapping orbs, big ones first.
    const cell = Math.max(170, Math.min(w, h) / 3.2);
    const orbs = [];
    for (let gy = -0.5; gy < h / cell + 0.5; gy++) {
      for (let gx = -0.5; gx < w / cell + 0.5; gx++) {
        const x = (gx + rand()) * cell;
        const y = (gy + rand()) * cell;
        const r = cell * (0.35 + rand() * 0.55);
        // Leave the vortex around the moon clear; it is drawn last.
        if (Math.hypot(x - moon.x, y - moon.y) < moon.r * 2.2 + r * 0.4) continue;
        orbs.push({ x, y, r, lit: rand() < 0.12 });
      }
    }
    orbs.sort((a, b) => b.r - a.r);
    for (const o of orbs) {
      if (o.lit) litOrb(rand, o.x, o.y, o.r * 0.55);
      else swirlOrb(rand, o.x, o.y, o.r, { gap: 3.2 + rand() * 2.5, bright: 0.35 + rand() * 0.4, arcs: 4 + rand() * 4 });
    }

    // The vortex: dense rings spiralling out from the PLAY moon.
    swirlOrb(rand, moon.x, moon.y, moon.r * 3.1, { inner: moon.r * 1.04, gap: 3, bright: 0.95, arcs: 9 });
  }

  let pending = 0;
  function schedule() {
    cancelAnimationFrame(pending);
    pending = requestAnimationFrame(draw);
  }

  window.addEventListener("resize", schedule);
  // Webfonts move the moon when they load; redraw so the vortex stays centred on it.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(schedule);
  window.redrawSwirls = schedule;
  schedule();
})();
