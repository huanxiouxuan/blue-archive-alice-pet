/* 序列帧播放器
 *
 * 只负责一件事：按 fps 换 <img> 的 src。
 * 角色的所有动作都在这里完成（点击后播一段帧，播完回到静态待机图）。
 * 形变引擎（motion.js）已移除：挤压 / 倾斜 / 呼吸 / 颠簸全部不再做，
 * 现在只保留水平翻转（--m-fx），贴边探头和走路朝向用它。
 *
 * 帧清单由主进程扫 assets/anim/<动作名>/anim.json 传过来（file:// 下 fetch 本地 json 会被 CORS 挡）。
 * 加新动作只要往 assets/anim/ 丢一个目录，不用改这里。
 */
(function () {
  // 帧图是 #petImg（容器 #pet 的内层），序列帧只管换它的 src；
  // 尺寸写到容器 #pet 上，这样部件层（同一容器）也跟着布局。
  const img = document.getElementById('petImg');
  const wrap = document.getElementById('pet');
  if (!img || !wrap) return;

  const MAX_H = 240; // 和 renderer.js 的 fixPetSize 保持一致
  let anims = {};
  let idleSrc = '';
  let idleW = 0;
  let idleH = 0;

  let cur = null; // 当前动作 { fps, frames, width, height, images }
  let idx = 0;
  let acc = 0;
  let last = 0;
  let mode = 'hold'; // hold | loop | once
  let onDone = null;
  let flip = 1;
  let raf = 0;
  let busy = false; // 正在加载帧（还没开始播），或者正在播 —— 两种状态都不许被打断
  let maxUntil = 0; // loop 模式的时间上限（走路用），到点自动收，不依赖主进程事件

  // 优先按身高（MAX_H）适配，超宽才按宽度缩。
  // 反过来做的话，跳跃帧（双马尾甩开，画幅 550 宽）会被压成 190px 高，
  // 切到待机（451 宽，235px 高）时角色会突然变大一圈。
  function applySize(w, h) {
    if (!w || !h) return;
    const dock = document.getElementById('dock');
    const availW = Math.max(80, (dock ? dock.clientWidth : 230) * 0.96);
    let H = MAX_H;
    let W = Math.round((H * w) / h);
    if (W > availW) {
      W = Math.round(availW);
      H = Math.round((W * h) / w);
    }
    wrap.style.width = W + 'px';
    wrap.style.height = H + 'px';
  }

  function setFlip(f) {
    flip = f;
    wrap.style.setProperty('--m-fx', String(f));
  }

  // 预加载并解码，避免换帧时闪一下白
  function loadFrames(list) {
    return Promise.all(
      list.map(
        (u) =>
          new Promise((res) => {
            const im = new Image();
            im.onload = () => {
              if (im.decode) im.decode().then(() => res(im)).catch(() => res(im));
              else res(im);
            };
            im.onerror = () => res(null);
            im.src = u;
          })
      )
    );
  }

  function hold() {
    mode = 'hold';
    maxUntil = 0;
    cur = null;
    onDone = null;
    setFlip(1);
    if (idleSrc) img.src = idleSrc;
    applySize(idleW, idleH);
  }

  function finish() {
    const cb = onDone;
    hold();
    if (cb) cb();
  }

  function tick(now) {
    raf = requestAnimationFrame(tick);
    if (mode === 'hold' || !cur) return;
    if (maxUntil && now >= maxUntil) {
      maxUntil = 0;
      finish();
      return;
    }
    if (!last) last = now;
    const dt = Math.min(0.25, (now - last) / 1000); // 掉帧时别一次跳好几帧
    last = now;
    acc += dt;
    const step = 1 / cur.fps;
    let changed = false;
    while (acc >= step) {
      acc -= step;
      idx++;
      if (idx >= cur.frames.length) {
        if (mode === 'loop') {
          idx = 0;
        } else {
          idx = cur.frames.length - 1;
          changed = true;
          break;
        }
      }
      changed = true;
    }
    if (changed) img.src = cur.frames[idx];
    if (mode === 'once' && idx >= cur.frames.length - 1 && acc < step) {
      // 末帧已经显示出来，留一帧的时间再收
      if (!cur._ending) {
        cur._ending = true;
        setTimeout(() => {
          if (cur && cur._ending) finish();
        }, step * 1000);
      }
    }
  }
  requestAnimationFrame(tick);

  window.Frames = {
    // 切换「待机图」（吸附到屏幕边缘时切成探头图，取消时换回来）
    setIdle(src) {
      if (!src) return;
      idleSrc = src;
      const im = new Image();
      im.onload = () => {
        idleW = im.naturalWidth;
        idleH = im.naturalHeight;
        if (mode === 'hold') applySize(idleW, idleH);
      };
      im.src = src;
      if (mode === 'hold') img.src = src;
    },

    init(src, list) {
      if (list && typeof list === 'object') anims = list;
      idleSrc = src || idleSrc;
      if (src) {
        const im = new Image();
        im.onload = () => {
          idleW = im.naturalWidth;
          idleH = im.naturalHeight;
          if (mode === 'hold') applySize(idleW, idleH);
        };
        im.src = src;
      }
    },

    setAnims(list) {
      if (list && typeof list === 'object') anims = list;
    },

    has(name) {
      return !!(anims[name] && anims[name].frames && anims[name].frames.length);
    },

    get playing() {
      return mode !== 'hold';
    },

    // 加载中或播放中都算忙：动作必须播完才能换下一个，中途点击直接忽略
    get busy() {
      return busy || mode !== 'hold';
    },

    // opts: { loop, flipX, onDone }
    async play(name, opts) {
      const a = anims[name];
      if (!a || !a.frames || !a.frames.length) return false;
      if (busy || mode !== 'hold') return false; // 不许打断正在播的动作
      const o = opts || {};
      busy = true;
      try {
        if (!a.images) {
          a.images = await loadFrames(a.frames);
        }
      } catch (e) {
        busy = false;
        return false;
      }
      busy = false;
      cur = a;
      a._ending = false; // 必须重置：这个标记挂在缓存的动作对象上，不清的话第二次播同一动作会卡在末帧
      idx = 0;
      acc = 0;
      last = 0;
      mode = o.loop ? 'loop' : 'once';
      maxUntil = o.maxMs ? performance.now() + o.maxMs : 0;
      onDone = o.onDone || null;
      setFlip(o.flipX ? -1 : 1);
      applySize(a.width, a.height);
      img.src = a.frames[0];
      return true;
    },

    stop() {
      hold();
    }
  };
})();
