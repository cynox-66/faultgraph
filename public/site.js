(function(){
  // Hosted scan status comes from the server's own capabilities answer. No hardcoded flag.
  var tag=document.getElementById('hosted-tag'), st=document.getElementById('hosted-status');
  var stag=document.getElementById('share-tag'), sst=document.getElementById('share-status');
  var setH=function(cls,t,msg){if(!tag)return;tag.className='tag '+cls;tag.textContent=t;st.textContent=msg;};
  var setS=function(cls,t,msg){if(!stag)return;stag.className='tag '+cls;stag.textContent=t;sst.textContent=msg;};
  if(tag||stag){
    if(location.protocol==='file:'){setH('warn','Not here','Hosted scanning needs the deployed site.');setS('warn','Not here','Share links need the deployed site.');}
    else{fetch('/api/capabilities',{headers:{accept:'application/json'}}).then(function(r){if(!r.ok)throw 0;return r.json();}).then(function(c){
      if(c&&c.github===true){setH('ok','Live','Hosted scanning is on. Public repos only, size and time limits apply, shown in the scan panel.');}
      else{setH('warn','Not switched on yet','Hosted scanning is not switched on. You can still scan a public repo from the local server.');}
      if(c&&c.share===true){setS('ok','Live','Share links are on. Each link shows when it expires. Anyone with the link can open the result.');}
      else{setS('warn','Not switched on yet','Share links are not switched on yet.');}
    }).catch(function(){setH('warn','Unavailable','Could not reach the scanner, so we are not claiming it works. Try the local server.');setS('warn','Unavailable','Could not check share links, so we are not claiming they work.');});}
  }
  // Step 4: Copy stays inert until both path inputs hold a usable value.
  // render() owns this flag; the click handler only reads it.
  var cfgReady = false;
  document.querySelectorAll('.code button').forEach(function(b){
    b.addEventListener('click', function(){
      var pre = b.parentNode.querySelector('pre'); if(/^Fix the paths/.test(pre.textContent)){return;}
      if (pre.id === 'config-out' && !cfgReady) { return; }
      var done = function(ok){ b.textContent = ok ? 'Copied' : 'Select + copy'; b.classList.toggle('setup-copied', ok); setTimeout(function(){ b.textContent = 'Copy'; b.classList.remove('setup-copied'); }, 1800); };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(pre.textContent).then(function(){done(true);}, function(){selectAll(pre);done(false);});
      } else { selectAll(pre); done(false); }
    });
  });
  function selectAll(el){ var r=document.createRange(); r.selectNodeContents(el); var s=getSelection(); s.removeAllRanges(); s.addRange(r); }

  var repo = document.getElementById('repo-path');
  var node = document.getElementById('node-path');
  var out = document.getElementById('config-out');
  var warn = document.getElementById('config-warn');
  var cfgBtn = out && out.parentNode ? out.parentNode.querySelector('button') : null;
  if (repo && node && out) {
    var render = function(){
      var r = repo.value.trim().replace(/\/+$/, ''), n = node.value.trim();
      var bad = (r && r.charAt(0) !== '/') || (n && n.charAt(0) !== '/') || /["\\\n]/.test(r + n);
      var ready = !bad && r !== '' && n !== '';
      cfgReady = ready;
      if (cfgBtn) { cfgBtn.setAttribute('aria-disabled', ready ? 'false' : 'true'); }
      warn.textContent = bad ? 'Use absolute paths that start with / and have no quotes or backslashes.' : (ready ? '' : 'Fill in both paths above to copy your config entry.');
      if(bad){out.textContent='Fix the paths above to see your config entry.';return;}
      var R = r || '<ABS_PATH_TO_REPO>', N = n || '<ABS_PATH_TO_NODE>';
      out.textContent = JSON.stringify({mcpServers:{'before-it-breaks':{command:N,args:[R+'/dist/src/m4/cli.js'],env:{PS04_SNAPSHOT_PATH:R+'/snapshot.json',PS04_VIEW_HTML:R+'/dist/web/index.html',FAULTLINE_ALLOWED_ROOTS:R}}}}, null, 2);
    };
    repo.addEventListener('input', render); node.addEventListener('input', render); render();
  }
})();

/* Step progress interaction: /setup only. Fills the pill as you scroll,
   marks the current step .setup-active, keeps aria-valuenow in sync.
   Guarded: returns immediately on any page without .setup-progress. */
(function(){
  var bar = document.querySelector('.setup-progress');
  var steps = document.querySelectorAll('.setup-page ol.steps > li');
  if (!bar || !steps.length || !('IntersectionObserver' in window)) { return; }
  var fill = bar.querySelector('.setup-progress-fill');
  var label = bar.querySelector('.setup-progress-text');
  var total = steps.length;
  var setStep = function(n){
    bar.setAttribute('aria-valuenow', n);
    fill.style.width = (n / total * 100) + '%';
    label.textContent = 'Step ' + n + ' of ' + total;
    steps.forEach(function(li, i){ li.classList.toggle('setup-active', i === n - 1); });
  };
  var io = new IntersectionObserver(function(entries){
    entries.forEach(function(en){
      if (en.isIntersecting) {
        var idx = Array.prototype.indexOf.call(steps, en.target);
        if (idx > -1) { setStep(idx + 1); }
      }
    });
  }, { rootMargin: '-45% 0px -45% 0px', threshold: 0 });
  steps.forEach(function(li){ io.observe(li); });
  setStep(1);
})();

/* Landing hero: scroll-driven cube-field scenes. A sticky full-viewport canvas
   scrubs through four scenes (scatter, converge, blast radius, settle) as the
   user scrolls a tall wrapper. Drag still rotates the camera. Reduced-motion:
   the wrapper collapses to one viewport and only the first scene shows. */
(function(){
  var cv = document.getElementById('scene');
  if (!cv || !cv.getContext) { return; }
  var ctx = cv.getContext('2d');
  var stage = document.getElementById('hero-stage');
  var wrapEl = document.getElementById('hero-scroll');
  if (!stage || !wrapEl) { return; }
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var layers = [];
  for (var li = 0; li < 4; li++) { var lel = document.getElementById('scene-layer-' + li); if (lel) { layers.push(lel); } }
  var dots = document.querySelectorAll('.siderail .sr-dots i');
  var pctEl = document.querySelector('.siderail .sr-pct');
  var scrollCue = document.querySelector('.scrolldown');

  var seed = 11;
  function rnd(){ seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; }
  var LIME = [213,255,64], ICE = [228,238,255], DIM = [140,146,130], WARN = [252,211,77];
  var V = [[-1,-1,-1],[1,-1,-1],[1,1,-1],[-1,1,-1],[-1,-1,1],[1,-1,1],[1,1,1],[-1,1,1]];
  var F = [[0,1,2,3],[4,5,6,7],[0,1,5,4],[2,3,7,6],[1,2,6,5],[0,3,7,4]];
  var cubes = [{ hx: 0, hy: -10, hz: 0, s: 46, tone: 'root', ph: 0, rx: .5, ry: .7, rz: .2 }];
  for (var i = 0; i < 24; i++) {
    var ang = rnd() * 6.283, rr = 170 + rnd() * 300, h = (rnd() - .5) * 320;
    var tone = rnd() < .30 ? 'ice' : (rnd() < .58 ? 'lime' : 'dim');
    cubes.push({ hx: Math.cos(ang) * rr, hy: h, hz: Math.sin(ang) * rr, s: 22 + rnd() * 48, rx: rnd() * 3.14, ry: rnd() * 3.14, rz: rnd() * 3.14, tone: tone, ph: rnd() * 6.283 });
  }
  // keyframes: home (implicit), k1 converge-merge, k2 blast ring, k3 floor lattice
  cubes.forEach(function(cb, idx){
    if (idx === 0) { cb.k1 = { x: 0, y: -4, z: 0 }; cb.k2 = { x: 0, y: -30, z: 0 }; cb.k3 = { x: 0, y: 320, z: 0 }; return; }
    var g = idx - 1;
    var a1 = g * 2.399, r1 = 4 + (g % 4) * 7;
    cb.k1 = { x: Math.cos(a1) * r1, y: -4 + ((g % 5) - 2) * 6, z: Math.sin(a1) * r1 };
    var a2 = g * 1.71 + (g % 3) * .5;
    var r2 = cb.tone === 'lime' ? 240 + (g * 37) % 110 : (cb.tone === 'ice' ? 360 + (g * 53) % 130 : 470 + (g * 29) % 110);
    cb.k2 = { x: Math.cos(a2) * r2, y: -150 + (g * 61) % 280, z: Math.sin(a2) * r2 };
    var gx = (g % 6) - 2.5, gz = Math.floor(g / 6) - 1.5;
    cb.k3 = { x: gx * 150, y: 320, z: gz * 150 + 40 };
  });
  function toneCol(t){ return t === 'ice' ? ICE : (t === 'dim' ? DIM : LIME); }
  function riskCol(t){ return t === 'lime' ? LIME : (t === 'ice' ? ICE : WARN); }
  function riskName(t){ return t === 'lime' ? 'HIGH' : (t === 'ice' ? 'UNCERTAIN' : 'DEGRADED'); }
  function sstep(x){ x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); }
  function mix(a, b, t){ return a + (b - a) * t; }

  var W = 0, H = 0, dpr = 1, cx = 0, cy = 0, scale = 1, mobile = false;
  var p = 0, userYaw = 0, tpitch = 0, drag = null, t0 = performance.now();
  function size(){
    var r = stage.getBoundingClientRect(); dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(1, Math.round(r.width)); H = Math.max(1, Math.round(r.height));
    cv.width = W * dpr; cv.height = H * dpr; mobile = W < 820;
    cx = mobile ? W * .5 : W * .62; cy = H * .46; scale = Math.min(1.15, Math.max(.55, W / 1250));
    if (reduced) { draw(performance.now()); }
  }
  function rot(v, rx, ry, rz){
    var c1 = Math.cos(rx), s1 = Math.sin(rx), c2 = Math.cos(ry), s2 = Math.sin(ry), c3 = Math.cos(rz), s3 = Math.sin(rz);
    var y = v[1] * c1 - v[2] * s1, z = v[1] * s1 + v[2] * c1;
    var x = v[0] * c2 + z * s2; z = -v[0] * s2 + z * c2;
    var x2 = x * c3 - y * s3; y = x * s3 + y * c3;
    return [x2, y, z];
  }
  function proj(pt, cyaw, syaw, cp, sp){
    var x = pt.x * cyaw - pt.z * syaw, z = pt.x * syaw + pt.z * cyaw, y = pt.y;
    var y2 = y * cp - z * sp, z2 = y * sp + z * cp;
    var f = 860 * scale / (z2 + 720);
    return { x: cx + x * f, y: cy + y2 * f, z: z2, f: f };
  }

  function draw(now){
    var t = (now - t0) / 1000;
    var yaw = .35 + p * 1.15 + userYaw;
    var pitch = Math.max(-.4, Math.min(.9, .28 + p * .22 + tpitch));
    var cyaw = Math.cos(yaw), syaw = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, W, H);

    var a1 = sstep((p - .16) / .14);   // converge
    var a2 = sstep((p - .52) / .14);   // blast ring
    var a3 = sstep((p - .82) / .12);   // settle to floor
    var floatAmp = reduced ? 0 : 9 * (1 - a1);

    // floor grid
    var fy = 250; ctx.lineWidth = 1;
    for (var g = -8; g <= 8; g++) {
      var gg = g * 70;
      [[-560, gg, 560, gg], [gg, -560, gg, 560]].forEach(function(s){
        var A = proj({ x: s[0], y: fy, z: s[1] }, cyaw, syaw, cp, sp), B = proj({ x: s[2], y: fy, z: s[3] }, cyaw, syaw, cp, sp);
        var al = Math.max(0, .15 - Math.abs(g) * .016) * (1 - a2 * .4);
        ctx.strokeStyle = 'rgba(213,255,64,' + al.toFixed(3) + ')'; ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y); ctx.stroke();
      });
    }

    // cube positions this frame
    var pts = cubes.map(function(cb){
      var x = cb.hx, y = cb.hy + Math.sin(t * .6 + cb.ph) * floatAmp, z = cb.hz;
      x = mix(x, cb.k1.x, a1); y = mix(y, cb.k1.y, a1); z = mix(z, cb.k1.z, a1);
      x = mix(x, cb.k2.x, a2); y = mix(y, cb.k2.y + Math.sin(t * .8 + cb.ph) * floatAmp * .4, a2); z = mix(z, cb.k2.z, a2);
      x = mix(x, cb.k3.x, a3); y = mix(y, cb.k3.y, a3); z = mix(z, cb.k3.z, a3);
      var spin = reduced ? 0 : t * .12;
      var s = cb.s * (cb.tone === 'root' ? (1 + a1 * .55 * (1 - a2)) : 1);
      var verts = V.map(function(v){
        var r = rot([v[0] * s, v[1] * s, v[2] * s], cb.rx + spin + userYaw * .15, cb.ry, cb.rz);
        return proj({ x: x + r[0], y: y + r[1], z: z + r[2] }, cyaw, syaw, cp, sp);
      });
      return { cb: cb, verts: verts, c: proj({ x: x, y: y, z: z }, cyaw, syaw, cp, sp) };
    });

    // blast-radius links (scene 2)
    var linkP = sstep((p - .56) / .12) * (1 - sstep((p - .84) / .1));
    if (linkP > .01) {
      var root = pts[0].c;
      for (var li2 = 1; li2 < pts.length; li2++) {
        var q = pts[li2].c, cb2 = pts[li2].cb;
        var lp = linkP * Math.min(1, Math.max(0, q.f));
        if (lp <= .02) { continue; }
        var rc = riskCol(cb2.tone);
        ctx.strokeStyle = 'rgba(' + rc.join(',') + ',' + (lp * .5).toFixed(3) + ')';
        ctx.lineWidth = cb2.tone === 'lime' ? 1.8 : 1.1;
        ctx.beginPath(); ctx.moveTo(root.x, root.y); ctx.lineTo(q.x, q.y); ctx.stroke();
        if (li2 <= 12 && lp > .5) {
          ctx.font = '600 10px ui-monospace,Menlo,Consolas,monospace'; ctx.textAlign = 'center';
          ctx.fillStyle = 'rgba(' + rc.join(',') + ',' + (lp * .95).toFixed(3) + ')';
          ctx.fillText(riskName(cb2.tone), q.x, q.y - 40 * q.f);
        }
      }
    }

    // faces, painter's sort
    var faces = [];
    pts.forEach(function(P){
      var cb = P.cb, col = toneCol(cb.tone);
      F.forEach(function(f, fi){
        var zAvg = (P.verts[f[0]].z + P.verts[f[1]].z + P.verts[f[2]].z + P.verts[f[3]].z) / 4;
        var light = .35 + .65 * Math.max(0, Math.cos(fi * 1.05 + cb.rx));
        var depth = .35 + .65 * Math.min(1, Math.max(.12, 1 - zAvg / 750));
        faces.push({ pts: [P.verts[f[0]], P.verts[f[1]], P.verts[f[2]], P.verts[f[3]]], z: zAvg, col: col, light: light, depth: depth, root: cb.tone === 'root' });
      });
    });
    faces.sort(function(a, b){ return b.z - a.z; });
    faces.forEach(function(fc){
      var c = fc.col;
      var mergeFade = fc.root ? 1 : (1 - a1 * .82 * (1 - a2));
      var fillA = (fc.root ? .45 : (fc.col === ICE ? .22 : (fc.col === LIME ? .14 : .07))) * fc.light * fc.depth * mergeFade;
      var edgeA = (fc.root ? 1 : .95) * fc.light * fc.depth * mergeFade;
      ctx.beginPath();
      ctx.moveTo(fc.pts[0].x, fc.pts[0].y);
      for (var i = 1; i < 4; i++) { ctx.lineTo(fc.pts[i].x, fc.pts[i].y); }
      ctx.closePath();
      ctx.fillStyle = 'rgba(' + c.join(',') + ',' + fillA.toFixed(3) + ')';
      ctx.fill();
      ctx.strokeStyle = 'rgba(' + c.join(',') + ',' + (edgeA * .30).toFixed(3) + ')'; ctx.lineWidth = 3.4; ctx.stroke();
      ctx.strokeStyle = 'rgba(' + c.join(',') + ',' + edgeA.toFixed(3) + ')'; ctx.lineWidth = 1.1; ctx.stroke();
    });

    // root glow: grows through converge and blast
    var rp = pts[0].c;
    var glowR = Math.max(1, (90 + a1 * 60 + linkP * 40 + Math.sin(t * 2) * 6 * linkP) * rp.f);
    var grd = ctx.createRadialGradient(rp.x, rp.y, 0, rp.x, rp.y, glowR);
    grd.addColorStop(0, 'rgba(213,255,64,' + (.5 + a1 * .2).toFixed(3) + ')'); grd.addColorStop(1, 'rgba(213,255,64,0)');
    ctx.globalCompositeOperation = 'lighter';
    ctx.fillStyle = grd; ctx.fillRect(rp.x - glowR, rp.y - glowR, glowR * 2, glowR * 2);
    ctx.globalCompositeOperation = 'source-over';
    if (a1 > .4 && a3 < .5) {
      ctx.font = '600 11px ui-monospace,Menlo,Consolas,monospace'; ctx.fillStyle = 'rgba(244,245,239,' + Math.min(1, a1).toFixed(2) + ')'; ctx.textAlign = 'center';
      ctx.fillText('CHANGED', rp.x, rp.y + 62 * scale);
    }

    // center vignette for the final CTA scene
    var c3 = sstep((p - .84) / .08);
    if (c3 > .01) {
      var cv2 = ctx.createRadialGradient(cx, H * .5, 0, cx, H * .5, Math.max(W, H) * .55);
      cv2.addColorStop(0, 'rgba(10,10,10,' + (.78 * c3).toFixed(3) + ')'); cv2.addColorStop(1, 'rgba(10,10,10,0)');
      ctx.fillStyle = cv2; ctx.fillRect(0, 0, W, H);
    }

    // veil to keep the text column legible
    var vg;
    if (mobile) {
      vg = ctx.createLinearGradient(0, H * .34, 0, H * .78);
      vg.addColorStop(0, 'rgba(10,10,10,0)'); vg.addColorStop(1, 'rgba(10,10,10,.92)');
      ctx.fillStyle = vg; ctx.fillRect(0, H * .34, W, H * .66);
    } else {
      vg = ctx.createLinearGradient(0, 0, W * .52, 0);
      vg.addColorStop(0, 'rgba(10,10,10,.9)'); vg.addColorStop(.65, 'rgba(10,10,10,.55)'); vg.addColorStop(1, 'rgba(10,10,10,0)');
      ctx.fillStyle = vg; ctx.fillRect(0, 0, W * .52, H);
    }
  }

  var LYR = [[0, .17], [.3, .52], [.58, .82], [.87, 2]];
  // capture hooks: ?p=0..1 pins scene progress; ?scrollto=N scrolls for captures
  var shotM = /[?&](?:p=([\d.]+)|scrollto=(\d+))/.exec(location.search);
  var pOverride = null;
  if (shotM && shotM[1]) { pOverride = Math.max(0, Math.min(1, parseFloat(shotM[1]))); }
  else if (shotM && shotM[2]) { setTimeout(function(){ window.scrollTo(0, parseInt(shotM[2], 10)); }, 80); }
  function frame(now){
    if (!reduced) {
      if (pOverride !== null) { p = pOverride; }
      else {
        var r = wrapEl.getBoundingClientRect();
        var total = Math.max(1, r.height - window.innerHeight);
        p = Math.max(0, Math.min(1, -r.top / total));
      }
      layers.forEach(function(el, i){
        var a = LYR[i][0], b = LYR[i][1];
        var vis = sstep((p - a) / .05) * (1 - sstep((p - b) / .05));
        if (i === 0) { vis = 1 - sstep((p - .15) / .05); }
        el.style.opacity = vis.toFixed(3);
        el.style.transform = 'translateY(' + ((1 - vis) * 34).toFixed(1) + 'px)';
        el.classList.toggle('on', vis > .6);
      });
      var scene = p < .2 ? 0 : (p < .55 ? 1 : (p < .85 ? 2 : 3));
      for (var di = 0; di < dots.length; di++) { dots[di].classList.toggle('on', di === scene); }
      if (pctEl) { pctEl.textContent = Math.round(p * 100) + '%'; }
      if (scrollCue) { scrollCue.style.opacity = Math.max(0, 1 - p * 10).toFixed(2); }
      draw(now);
      requestAnimationFrame(frame);
    }
  }

  size();
  window.addEventListener('resize', size);
  if (typeof ResizeObserver !== 'undefined') { new ResizeObserver(size).observe(stage); }
  stage.addEventListener('pointermove', function(e){
    if (!drag) { return; }
    userYaw += (e.clientX - drag.x) * .006;
    tpitch = Math.max(-.5, Math.min(.5, tpitch + (e.clientY - drag.y) * .004));
    drag = { x: e.clientX, y: e.clientY };
    if (reduced) { draw(performance.now()); }
  });
  cv.addEventListener('pointerdown', function(e){ drag = { x: e.clientX, y: e.clientY }; try { cv.setPointerCapture(e.pointerId); } catch (x) {} });
  function end(){ drag = null; }
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  if (reduced) { draw(performance.now()); } else { requestAnimationFrame(frame); }
  window.__sceneDraw = function(){ draw(performance.now()); };
})();

/* Scroll reveals on content sections (all pages). */
(function(){
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) { return; }
  if (!('IntersectionObserver' in window)) { return; }
  var els = document.querySelectorAll('main section .wrap > *');
  if (!els.length) { return; }
  for (var i = 0; i < els.length; i++) { els[i].classList.add('rv'); }
  var io = new IntersectionObserver(function(entries){
    entries.forEach(function(en){ if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } });
  }, { rootMargin: '0px 0px -12% 0px', threshold: .05 });
  for (var j = 0; j < els.length; j++) { io.observe(els[j]); }
})();

/* Waitlist form: /pricing only. Posts to /api/waitlist; falls back to mailto when the
   waitlist endpoint is not switched on, so the page never pretends a signup was saved. */
(function(){
  var box=document.getElementById('waitlist'); if(!box) return;
  var input=document.getElementById('wl-email'), hint=box.querySelector('.hint'), btn=document.getElementById('wl-button');
  if(!input||!hint||!btn) return;
  btn.addEventListener('click',function(){
    var email=input.value.trim();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){hint.className='hint err';hint.textContent='Enter a valid email address.';return;}
    btn.disabled=true; hint.className='hint'; hint.textContent='Saving...';
    fetch('/api/waitlist',{method:'POST',headers:{'content-type':'application/json',accept:'application/json'},body:JSON.stringify({email:email})})
      .then(function(r){ if(!r.ok) throw 0; hint.className='hint ok'; hint.textContent='Saved. We will only email you if a paid tier launches.'; })
      .catch(function(){ btn.disabled=false; hint.className='hint err'; hint.innerHTML='Could not save right now. Email us instead: <a href="mailto:devj2311@gmail.com?subject=Faultline%20waitlist">devj2311@gmail.com</a>'; });
  });
})();

/* Mobile nav toggle: shows/hides the header link panel under 700px. */
(function(){
  var t=document.querySelector('.nav-toggle'),h=document.querySelector('header.top');
  if(!t||!h)return;
  t.addEventListener('click',function(){
    var open=h.classList.toggle('nav-open');
    t.setAttribute('aria-expanded',open?'true':'false');
  });
})();
