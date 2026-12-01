// The SVG is drawn in the XY plane, with +Z toward the viewer.
function buildJoint(T, canvas, context) {
  const renderer = new T.WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.setClearColor(0, 0);
  const scene = new T.Scene();
  const joint = new T.Group();
  scene.add(joint);
  const camera = new T.PerspectiveCamera(20, 1, 1, 2400);
  const rad = T.MathUtils.degToRad;
  const fill = new T.HemisphereLight(0xffffff, 0xd5d9e0, 1.65);
  scene.add(fill);
  const sun = new T.DirectionalLight(0xffffff, 2.1);
  sun.position.set(-160, 210, 540);
  scene.add(sun);

  function piece(shape, options) {
    const geometry = new T.ExtrudeGeometry(shape, { bevelEnabled: false, curveSegments: 16, ...options });
    const mesh = new T.Mesh(geometry, new T.MeshStandardMaterial({ roughness: 0.8, metalness: 0 }));
    joint.add(mesh);
    return mesh;
  }
  // Coordinates mirror the two paths in tenon-symbol-black.svg about (128,128).
  const top = new T.Shape();
  top.moveTo(-82, 104);
  top.lineTo(82, 104);
  top.absarc(82, 82, 22, Math.PI / 2, 0, true);
  top.lineTo(104, 52);
  top.lineTo(26, 52);
  top.lineTo(26, -26);
  top.lineTo(-26, -26);
  top.lineTo(-26, 52);
  top.lineTo(-104, 52);
  top.lineTo(-104, 82);
  top.absarc(-82, 82, 22, Math.PI, Math.PI / 2, true);
  const upper = piece(top, { depth: 26 });
  const front = upper.material;
  const side = front.clone();
  upper.material = [front, side]; // ExtrudeGeometry groups the caps and sidewalls separately.
  const bottom = new T.Shape();
  bottom.moveTo(-104, 26);
  bottom.lineTo(-52, 26);
  bottom.lineTo(-52, -52);
  bottom.lineTo(104, -52);
  bottom.lineTo(104, -82);
  bottom.absarc(82, -82, 22, 0, -Math.PI / 2, true);
  bottom.lineTo(-82, -104);
  bottom.absarc(-82, -82, 22, -Math.PI / 2, -Math.PI, true);
  bottom.closePath();
  const lower = piece(bottom, { depth: 26 });
  upper.position.z = lower.position.z = -13;

  function roundedSquare(half, radius) {
    const shape = new T.Shape();
    const c = half - radius;
    shape.moveTo(-c, half);
    shape.absarc(c, c, radius, Math.PI / 2, 0, true);
    shape.absarc(c, -c, radius, 0, -Math.PI / 2, true);
    shape.absarc(-c, -c, radius, -Math.PI / 2, -Math.PI, true);
    shape.absarc(-c, c, radius, Math.PI, Math.PI / 2, true);
    return shape;
  }
  // A 3u bevel grows this core to 52 × 52 × 26. Its face sits flush with both beams.
  const key = piece(roundedSquare(23, 3), {
    depth: 20, bevelEnabled: true, bevelSize: 3, bevelThickness: 3, bevelSegments: 3,
  });
  key.position.set(78, 0, -10);
  const inlay = piece(roundedSquare(21, 3), { depth: 0.2 });
  key.add(inlay);
  inlay.position.z = 23;

  // Bake a feathered contact patch once. Its transparent perimeter stays inside the canvas.
  const mask = document.createElement('canvas');
  mask.width = mask.height = 128;
  const ctx = mask.getContext('2d');
  const feather = ctx.createRadialGradient(64, 64, 0, 64, 64, 62);
  feather.addColorStop(0, '#000');
  feather.addColorStop(0.48, 'rgba(0,0,0,.53)');
  feather.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = feather;
  ctx.fillRect(0, 0, 128, 128);
  const shadowMap = new T.CanvasTexture(mask);
  const shadow = new T.Sprite(new T.SpriteMaterial({ map: shadowMap, opacity: 0.075, depthWrite: false }));
  shadow.position.set(0, -113, 0);
  shadow.scale.set(169, 18, 1);
  scene.add(shadow);
  let lastWidth, lastHeight;
  function frameCamera(width, height) {
    camera.aspect = width / height;
    const distance = Math.max(125, 143 / camera.aspect) / Math.tan(rad(camera.fov / 2));
    camera.position.setFromSphericalCoords(distance, rad(76), rad(20));
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    camera.clearViewOffset();
    // Project two silhouette points in the locked pose, leaving room outside the grid for parallax.
    const right = new T.Vector3(104, 82, -13).project(camera);
    const bottom = new T.Vector3(82, -104, 13).project(camera);
    const bleed = parseFloat(getComputedStyle(canvas).getPropertyValue('--joint-bleed'));
    camera.setViewOffset(width, height, (right.x - 1) * width / 2 + bleed,
      (-bottom.y - 1) * height / 2 + bleed, width, height);
  }
  return {
    theme() {
      const css = getComputedStyle(canvas);
      const daylight = document.documentElement.dataset.surface !== 'charcoal';
      fill.intensity = daylight ? 2.4 : 1.65;
      sun.intensity = daylight ? 1.5 : 2.1;
      if (daylight) sun.position.set(-210, 180, 540);
      else sun.position.set(-160, 210, 540);
      for (const [material, name] of [[front, 'top'], [side, 'side'], [lower.material, 'bottom'],
        [key.material, daylight ? 'housing' : 'key'], [inlay.material, 'key']]) {
        material.color.setStyle(css.getPropertyValue('--joint-' + name).trim());
      }
      inlay.visible = shadow.visible = daylight;
    },
    draw(beam, seat, yaw, pitch) {
      upper.position.y = 13 * (1 - beam);
      lower.position.y = -upper.position.y;
      key.position.z = -10 + 26 * (1 - seat);
      key.position.y = 24 * (1 - seat);
      joint.rotation.set(rad(pitch), rad(yaw), 0, 'YXZ');
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      if (width !== lastWidth || height !== lastHeight) {
        frameCamera(width, height);
        lastWidth = width;
        lastHeight = height;
      }
      const dpr = Math.min(devicePixelRatio, 2);
      if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
      if (canvas.width !== Math.floor(width*dpr) || canvas.height !== Math.floor(height*dpr)) {
        renderer.setSize(width, height, false);
      }
      renderer.render(scene, camera);
    },
    dispose() {
      scene.traverse(object => {
        object.geometry?.dispose();
        if (Array.isArray(object.material)) object.material.forEach(material => material.dispose());
        else object.material?.dispose();
      });
      shadowMap.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
  };
}

// Invert the time component of cubic-bezier(.16,1,.3,1).
function ease(time) {
  if (time <= 0 || time >= 1) return Math.min(1, Math.max(0, time));
  let low = 0, high = 1;
  for (let i = 0; i < 15; i++) {
    const t = (low + high) / 2, s = 1 - t;
    if (3*s*s*t*.16 + 3*s*t*t*.3 + t*t*t < time) low = t;
    else high = t;
  }
  return 1 - (1 - (low + high) / 2) ** 3;
}

function mount(stage) {
  const head = stage.querySelector('.studio-empty-head');
  const canvas = document.createElement('canvas');
  canvas.className = 'welcome-joint';
  canvas.setAttribute('aria-hidden', 'true');
  const desktop = matchMedia('(min-width: 900px)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const off = () => reduced.matches || document.documentElement.dataset.motion === 'off';
  const events = new AbortController();
  const options = { signal: events.signal };
  let view, loading = false, unsupported = false, intersecting = false, active = false;
  let frame = 0, start = null, last = 0, yaw = 0, pitch = 0, targetYaw = 0, targetPitch = 0;
  const visible = () => stage.isConnected && intersecting && desktop.matches && !document.hidden && stage.getClientRects().length > 0;

  function invalidate() {
    if (active && view && !frame) frame = requestAnimationFrame(draw);
  }
  function draw(now) {
    frame = 0;
    if (!visible()) return sync();
    if (start === null) start = now;
    const still = off();
    const elapsed = still ? 770 : now - start;
    if (still) start = now - 770;
    const blend = 1 - Math.exp(-Math.min(now - last, 50) / 65);
    last = now;
    yaw += (targetYaw - yaw) * blend;
    pitch += (targetPitch - pitch) * blend;
    if (Math.abs(targetYaw-yaw) < .015) yaw = targetYaw;
    if (Math.abs(targetPitch-pitch) < .015) pitch = targetPitch;
    if (still) yaw = pitch = targetYaw = targetPitch = 0;
    canvas.style.opacity = String(ease(elapsed / 160));
    view.draw(ease(elapsed/600), ease((elapsed-450)/320), yaw, pitch);
    if (elapsed < 770 || yaw !== targetYaw || pitch !== targetPitch) invalidate();
  }
  async function sync() {
    if (!visible()) {
      cancelAnimationFrame(frame);
      frame = 0;
      active = false;
      start = null;
      canvas.style.opacity = '0';
      yaw = pitch = targetYaw = targetPitch = 0;
      return;
    }
    active = true;
    if (!view && !loading && !unsupported) {
      loading = true;
      const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
      if (!context) { unsupported = true; return; }
      try {
        const T = await import('./vendor/three/three.module.min.js');
        if (!stage.isConnected) { context.getExtension('WEBGL_lose_context')?.loseContext(); return; }
        view = buildJoint(T, canvas, context);
        head.append(canvas);
        resize.observe(canvas);
      } finally { loading = false; }
    }
    if (view && visible()) { view.theme(); invalidate(); }
  }
  const intersection = new IntersectionObserver(([entry]) => { intersecting = entry.isIntersecting; sync(); });
  intersection.observe(head);
  const resize = new ResizeObserver(invalidate);
  const theme = new MutationObserver(sync);
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion','data-surface'] });
  const removal = new MutationObserver(() => {
    if (stage.isConnected) return;
    removal.disconnect();
    intersection.disconnect();
    resize.disconnect();
    theme.disconnect();
    events.abort();
    cancelAnimationFrame(frame);
    view?.dispose();
  });
  removal.observe(document.body, { childList: true, subtree: true });
  for (const query of [desktop, reduced]) query.addEventListener('change', sync, options);
  document.addEventListener('visibilitychange', sync, options);
  stage.addEventListener('pointermove', event => {
    if (!active || off() || event.pointerType === 'touch') return;
    const rect = stage.getBoundingClientRect();
    targetYaw = 8 * ((event.clientX - rect.left) / rect.width * 2 - 1);
    targetPitch = 5 * ((event.clientY - rect.top) / rect.height * 2 - 1);
    invalidate();
  }, options);
  stage.addEventListener('pointerleave', () => {
    if (off() || (!targetYaw && !targetPitch)) return;
    targetYaw = targetPitch = 0;
    invalidate();
  }, options);
}

const stage = document.getElementById('welcomeStage');
if (stage) mount(stage);
