/* 自动播放声音 —— 内容脚本
 *
 * 要解决的问题：
 *   不少站点（抖音、微博之类）的弹窗视频是**静音自动播放**的，想听声音必须去点
 *   视频右下角那个音量键。这个脚本就是把那一步自动化掉。
 *
 * 关键认知：**自动播放策略管的只是"能不能带声音地开始播放"，不管"播放中改静音状态"。**
 *   站点之所以静音，是它自己调的（`video.muted = true` 之后再 `play()`），
 *   不是因为浏览器不让。所以我们要做的不是去对抗浏览器策略，
 *   而是**在它开始播之后把 muted 改回 false** —— 这正是用户点那个音量键时发生的事。
 *
 * 两件事必须同时成立才不会翻车：
 *   ① 要能"抢在站点静音之后"把它改回来 —— 靠 play/loadeddata 事件 + 有界重试
 *   ② 要"不去抢用户的手"         —— 用户自己点了静音，就不能再给他打开
 *
 * ②的实现方式有两层账，缺一不可：
 *   · handled     —— **每个媒体元素每一轮只处理一次**。处理完就打标记，
 *                    之后用户怎么调都是他的自由，我们不再插手。
 *   · mutedByUser —— 我们动过手之后用户又按了静音键（真实动作必伴随一次按下），
 *                    那就是他要的。这一轮到此为止，哪怕站点随后又 loadstart 一次，
 *                    也不许再抢回来。
 * 只有站点真的换了视频（currentSrc 变了）才会把这两笔账一起清掉，重新给一轮机会。
 * 这样既不用去猜"这次静音是谁干的"，也不会和用户打架。
 *
 * 两个曾经踩过的坑，改这个文件之前先看一眼：
 *   · state.src 必须在建 state 的那一刻就填上。留空的话，元素被事件路径处理过之后，
 *     下一轮 sweep 会看到"元素有 src、state 里是空"，误判成站点换了视频，
 *     把 handled 和正在排队的重试定时器一起清掉 —— 用户的静音会被周期扫描打开，
 *     而且延迟静音的重试链路会整个失灵。
 *   · sweep 里的 apply 必须和事件路径用同一套"该不该出手"的判断，
 *     否则 handled 只挡得住事件，挡不住定时器。
 *
 * 第三笔账：**不是每个 <video> 都是"用户在看的那一个"**。
 *   页面里还有站点自己插的预览：搜索结果里的直播卡片、文章里挂的自动播放小窗。
 *   它们自己会播、自己会循环、而且默认静音 —— 照着"静音就打开"的规矩一路做下去，
 *   整页预览会同时开口。所以出手前先过一遍 isDecoration()，详见那一节。
 */
(() => {
  'use strict';

  // 同一个页面可能因为 all_frames / SPA 重入，防重复注入
  if (window.__autoSoundInjected) return;
  window.__autoSoundInjected = true;

  const DEFAULTS = {
    enabled: true,      // 总开关
    volume: 1,          // 目标音量 0~1
    autoPlay: false,    // 合并版固定关闭：会让多个视频一起响，见 normalize()
    skipPreview: true,  // 不碰页面里的预览小视频（搜索结果卡片、插入的直播窗口）
    exclude: ''         // 不生效的网站，逗号 / 换行分隔
  };

  const SWEEP_MS = 900;       // 周期性扫一遍页面，兜住 MutationObserver 漏掉的
  const SHADOW_EVERY = 5;     // 每隔几轮额外翻一次 shadow DOM（贵，所以低频）
  const RETRY_AT = [250, 700, 1500];   // 抢回静音的重试时刻(ms)：站点延迟静音也能追上
  const MIN_SIDE = 120;       // 渲染盒子有一条边小于这个像素，就不是给人看的
  const DECO_TTL = 1500;      // 装饰判定的保鲜期(ms)：DOM 变了最多 1.5s 后重新判断
  const GEO_TTL = 1500;       // 几何缓存的保鲜期(ms)

  let settings = Object.assign({}, DEFAULTS);
  let ready = false;          // 设置读回来之前一律不动手，免得误判用户的偏好
  let sweepCount = 0;
  let sweepTimer = 0;

  /* ==================== 设置 ==================== */

  /* 音量夹到 10%~100%。
   * 下限定在 0.1 而不是 0，是因为"音量 0%"和这个插件本身的目的（要有声音）
   * 是矛盾的，留着只会让行为变得没法解释（取消了静音却还是没声音）。
   * 直接不给这个区间，省得用户自己把自己绕进去。 */
  const MIN_VOL = 0.1;

  function clampVol(v) {
    v = Number(v);
    if (!isFinite(v)) return 1;
    return Math.min(1, Math.max(MIN_VOL, v));
  }

  /**
   * 千川 / 巨量后台：这类页面的视频是"鼠标滑上去才播"的素材预览，
   * 用户就是想在滑上去的时候听到声音，所以这里不套用 skipPreview 那套
   * "预览一律不碰"的规则 —— 原版扩展能出声，恰恰是因为它没认出预览。
   * 满屏一起响的问题由 fixes/one-video-only.js 负责（同时只播一个）。
   */
  function isQianchuanPage() {
    try {
      const h = String(location.hostname || '').toLowerCase();
      return /(^|\.)(jinritemai|oceanengine)\.com$/.test(h);
    } catch (_) { return false; }
  }

  function normalize(raw) {
    const s = Object.assign({}, DEFAULTS, raw || {});
    return {
      enabled: !!s.enabled,
      volume: clampVol(s.volume),
      /* 合并版固定关闭，不再读 storage 里的旧值。
       * 原因有两条：
       *   ① 合并后的弹窗没有这个开关，用户关不掉它
       *   ② 它会和站点自己的"一次只播一个"逻辑打架 —— 千川里把鼠标移到第二个视频，
       *      站点暂停第一个，我们下一轮又把它 play 回去，结果两个一起响
       * 需要这个能力的话，得先在弹窗里补一个开关，再放开这里。 */
      autoPlay: false,
      skipPreview: isQianchuanPage() ? false : !!s.skipPreview,
      exclude: String(s.exclude == null ? '' : s.exclude)
    };
  }

  /** 把排除列表拆成关键词数组（逗号 / 分号 / 空白 都算分隔符） */
  function excludeList() {
    return String(settings.exclude || '')
      .split(/[,，;；\s]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean);
  }

  /** 当前网站是否在排除列表里 */
  function hostExcluded() {
    const list = excludeList();
    if (!list.length) return false;
    const h = String(location.hostname || '').toLowerCase();
    if (!h) return false;
    for (let i = 0; i < list.length; i++) {
      const k = list[i];
      if (h === k) return true;
      if (h.length > k.length && h.slice(-(k.length + 1)) === '.' + k) return true;  // 子域名也算
      if (k.length > 3 && h.indexOf(k) !== -1) return true;                          // 关键词
    }
    return false;
  }

  /** 现在这一刻该不该动手 */
  function active() {
    return ready && settings.enabled && !hostExcluded();
  }

  /* ==================== 每个媒体元素的状态 ==================== */

  const state = new WeakMap();

  function srcOf(m) {
    return String((m && (m.currentSrc || m.src)) || '');
  }

  function st(m) {
    let s = state.get(m);
    if (!s) {
      /* src 必须在这里就记下来，不能留空。
       * 元素很可能是先被 play 事件处理掉（那时才第一次建 state）才轮到 sweep 扫到它。
       * 留空的话 sweep 会认为"站点换了视频"，把 handled 清掉、把重试定时器全杀 —— 
       * 后果见文件头注释。 */
      s = { handled: false, src: srcOf(m), appliedAt: 0, mutedByUser: false,
            timers: [], deco: false, decoAt: 0 };
      state.set(m, s);
    }
    return s;
  }

  /**
   * 这一轮还要不要我们出手？
   *   handled     —— 已经管过了，之后用户怎么调都是他的自由
   *   mutedByUser —— 用户自己按的静音，这一轮绝不再抢
   * 事件路径和定时扫描都必须走这个判断，少一边就会露馅。
   */
  function shouldTouch(s) {
    return !s.handled && !s.mutedByUser;
  }

  /** 站点换了视频（同一个 <video> 被复用）：两笔账一起清掉，重新给一轮机会 */
  function resetMedia(m) {
    const s = st(m);
    clearTimers(s);
    const cur = srcOf(m);
    if (cur !== s.src) s.mutedByUser = false;   // 真换了视频，上一个"用户要静音"的记性作废
    s.src = cur;
    s.handled = false;
  }

  function clearTimers(s) {
    for (let i = 0; i < s.timers.length; i++) clearTimeout(s.timers[i]);
    s.timers.length = 0;
  }

  /* ==================== 用户手势 ==================== */

  /* 站点那个音量键是"点"出来的，所以任何一次按下都记一笔时间。
   * 重试抢静音时，只要"按下"发生在我们动手之后，就认定是用户在操作，立刻收手。 */
  let lastGestureAt = 0;

  function onGesture() {
    lastGestureAt = Date.now();
    noteGestureMute();
    retryPending();
  }

  /* 我们动过手之后，用户又按了一下、而它现在是静音的 —— 那就是用户自己要的。
   * 当场记下来，而不是等 900ms 后的周期扫描，免得中间那段时间站点再 loadstart 一次
   * 就把 handled 清掉、我们又去把声音打开。
   * 只对"我们管过"的元素记账：用户随手点一下不该中断还没开始的第一次处理。 */
  function noteGestureMute() {
    let list;
    try { list = document.querySelectorAll('video,audio'); } catch (_) { return; }
    for (let i = 0; i < list.length; i++) {
      const s = state.get(list[i]);
      if (s && s.handled && list[i].muted) s.mutedByUser = true;
    }
  }

  /* 取消静音之后没能播起来的（浏览器策略拦了 play），
   * 等下一次用户手势再补一次 —— 那时候有 activation，能过。 */
  const pending = new Set();

  function safePlay(m) {
    let p;
    try { p = m.play(); } catch (_) { return; }
    // jsdom 里 play() 没实现，会返回 undefined —— 不能直接 .catch
    if (p && typeof p.catch === 'function') {
      p.then(() => pending.delete(m), () => pending.add(m));
    }
  }

  function retryPending() {
    if (!pending.size) return;
    pending.forEach((m) => {
      if (!m || !m.isConnected) { pending.delete(m); return; }
      let p;
      try { p = m.play(); } catch (_) { pending.delete(m); return; }
      if (p && typeof p.catch === 'function') p.then(() => pending.delete(m), () => {});
      else pending.delete(m);
    });
  }

  /* ==================== 核心：处理一个媒体元素 ==================== */

  function isMedia(el) {
    return !!el && (el.tagName === 'VIDEO' || el.tagName === 'AUDIO');
  }

  /* ==================== 装饰性 / 预览视频的识别 ====================
   *
   * 页面上不只有"用户在看的那一个"视频。搜索结果里的直播卡片、文章里插的
   * 自动播放小窗，都是站点自己塞进来的**预览**：它们自己会播、自己会循环、
   * 而且默认是静音的 —— 照着"静音就打开声音"的规矩一路做下去，
   * 一页预览会同时开口，而且因为循环，响起来就没完。
   *
   * 所以出手前先问一句"这是不是给人看的那个播放器"。四条判据，命中一条就不碰：
   *   ① 视频被包在可跳转的 <a href> 里 —— 它是一张"点了会跳走"的卡片/预览
   *   ② 渲染盒子为零                    —— 压根没画出来（display:none 之类）
   *   ③ 有一条边小于 MIN_SIDE           —— 缩略图、以及用来埋点的 1px 视频
   *   ④ 自己循环 + 没有控制条 + 页面上还有比它大的视频 —— 环境/背景视频
   *
   * ④ 里那句"还有比它大的"是关键。循环本身不足以判死：弹窗里的创意预览也可能
   * 带 loop，一刀切会把用户真正想听的那一个也砍掉。而弹窗播放器通常就是页面上
   * **最大**的那个视频，用"我是不是最大的"把它摘出来，比只看 loop 稳得多。
   *
   * 还有一层保险：判定结果带 1.5s 保鲜期。DOM 结构变了（卡片被提升成弹窗、
   * 小图被放大）最多 1.5 秒就会重新判一次，不会把一次误判钉死整个会话。
   */

  function boxOf(m) {
    try {
      const r = m.getBoundingClientRect && m.getBoundingClientRect();
      if (!r) return null;
      return { w: r.width, h: r.height };
    } catch (_) { return null; }
  }

  let geoAt = 0;         // 上次量几何的时刻
  let geoMaxArea = 0;    // 页面上最大的那个媒体元素有多大
  let geoOk = false;     // 这轮量出来的几何可不可信（见下面 refreshGeo 的说明）

  /**
   * 量一遍页面几何（最大的媒体元素有多大）。
   * sweep 每轮开头刷一次；事件路径发现过期了才补一次。
   * 单独拎出来是为了把"读几何"和"改 muted"分开 —— 详见 sweep 里的说明。
   *
   * geoOk 是这个文件里最要紧的一道保险：**量不出面积的时候，尺寸类判据全部作废**，
   * 只留下"在不在链接里"那条语义判据。理由是所有尺寸规则都建立在
   * getBoundingClientRect 之上，而它在若干正常场景下会整页返回 0×0
   * （页面还没布局、元素在 display:none 的容器里、某些内嵌浏览器的怪状态）。
   * 要是这时候还照着"尺寸是 0 → 这是装饰视频"去判，插件就会在所有网站上
   * **静默失效** —— 不报错、不提示，只是再也不开声音了。那种 bug 找起来最费劲。
   * 所以：判不出来的时候，倒向"照旧出手"这一边。
   */
  function refreshGeo() {
    const now = Date.now();
    geoAt = now;
    let max = 0;
    try {
      const all = document.querySelectorAll('video,audio');
      for (let i = 0; i < all.length; i++) {
        const b = boxOf(all[i]);
        if (b && b.w * b.h > max) max = b.w * b.h;
      }
    } catch (_) { max = 0; }
    geoMaxArea = max;
    geoOk = max > 0;
  }

  function geoFresh() {
    return geoAt !== 0 && (Date.now() - geoAt) < GEO_TTL;
  }

  /** ① 视频被包在可跳转的 <a href> 里 —— 点击会跳走，说明它是卡片不是播放器 */
  function inNavLink(m) {
    try {
      const a = m.closest && m.closest('a[href]');
      if (a) {
        const href = String(a.getAttribute('href') || '').trim();
        if (href && href.charAt(0) !== '#' && !/^javascript:/i.test(href)) return true;
      }
      /* 有些卡片的 <a> 根本不写 href，跳转交给 JS —— 抖音首页的直播位就是这样：
       *   <a class="LiveLinkA" target="_blank" rel="noopener noreferrer">
       * 没有 href 就匹配不到上面那条，只能靠 target="_blank" 认出来：
       * 它同样是一张"点了会跳走"的卡片，不是给人听声音的播放器。 */
      return !!(m.closest && m.closest('a[target="_blank"]'));
    } catch (_) { return false; }
  }

  /**
   * 用户是否已经在这页交互过。
   *
   * 浏览器规定：用户没交互之前，把静音视频改成有声属于"不合法的自动播放"，
   * 它不会只把声音掐掉，而是**直接把视频暂停**。千川的素材预览就是这样：
   * 鼠标移上去刚要播，被我们改成有声，立刻停住，还得再点一下才继续。
   * 所以没交互过就先不动 muted，等用户点过页面再说。
   */
  function canUnmute() {
    try {
      const ua = navigator.userActivation;
      if (ua && typeof ua.hasBeenActive === 'boolean') return ua.hasBeenActive;
    } catch (_) {}
    return true;   // 拿不到这个 API 就按老行为走，不倒退成"永远不出声"
  }

  /** 预览浮层：站点自己弹的悬停小窗，不是用户要看的主播放器 */
  function inPreviewLayer(m) {
    try {
      return !!(m.closest && m.closest(
        '[class*="media-preview"],[class*="mediaPreview"],[class*="MediaPreview"],' +
        '[class*="preview-video"],[class*="video-preview"]'
      ));
    } catch (_) { return false; }
  }

  /** 直播预览：抖音首页的直播位用 #AUTOPLAY_LIVE_CARD / *.liveCardPlayer 包着 */
  function inLiveCard(m) {
    try {
      return !!(m.closest && m.closest('#AUTOPLAY_LIVE_CARD,[class*="liveCardPlayer"],[class*="LiveCardPlayer"]'));
    } catch (_) { return false; }
  }

  /** ④ 自己循环 + 没有控制条 + 页面上还有比它大的视频 —— 环境视频，不是主角 */
  function loopsAsAmbient(m, box) {
    try {
      if (!m.hasAttribute || !m.hasAttribute('loop')) return false;
      if (m.controls) return false;                        // 有控制条 = 正经播放器
      if (!box) return false;
      const area = box.w * box.h;
      /* geoMaxArea 为 0 说明还没量过。这时按"不是环境视频"处理，也就是**照旧出手**，
       * 和加这套判据之前的行为一致 —— 判不出来的时候，倒向已知的那一边。 */
      return area > 0 && geoMaxArea > 0 && area < geoMaxArea;
    } catch (_) { return false; }
  }

  /** 不带缓存的完整判定 */
  function computeDecoration(m) {
    if (inLiveCard(m)) return true;                                 // 直播预览，明确不是主角
    if (inPreviewLayer(m)) return true;                             // ⑤ 悬停预览浮层
    if (inNavLink(m)) return true;                                  // ① 语义判据，不依赖布局
    if (!geoFresh()) refreshGeo();
    if (!geoOk) return false;                                       // 几何不可信 → 尺寸类判据全部作废
    const b = boxOf(m);
    if (b && (b.w <= 0 || b.h <= 0)) return true;                   // ②
    if (b && Math.min(b.w, b.h) < MIN_SIDE) return true;            // ③
    return loopsAsAmbient(m, b);                                    // ④
  }

  /** 带保鲜期的判定。sweep 里已经整批量过，这里通常直接命中缓存，不再碰布局 */
  function isDecoration(m) {
    const s = state.get(m);
    const now = Date.now();
    if (s && s.decoAt && (now - s.decoAt) < DECO_TTL) return s.deco;
    const v = computeDecoration(m);
    if (s) { s.deco = v; s.decoAt = now; }
    return v;
  }

  /**
   * 把当前设置应用到某个 <video>/<audio> 上。
   * @param {boolean} claim true = 这一轮算数，处理完就标记 handled（只有 play 用）
   */
  function apply(m, claim) {
    if (!active() || !isMedia(m)) return;
    const s = st(m);

    // 装饰/预览视频一律不碰：既不开声音，也不改音量。
    // 这里返回而**不打 handled** —— 万一它之后脱离 <a> 或变大（卡片被提升成弹窗），
    // 判定会自己翻过来，我们下一轮就能正常出手。
    if (settings.skipPreview && isDecoration(m)) return;

    // 源换了但没走 loadstart（有些播放器直接改 src 属性）：自己同步一次，
    // 顺便把上一轮"用户要静音"的记性作废 —— 换视频了就是一个新开始
    const cur = srcOf(m);
    if (cur && cur !== s.src) { s.src = cur; s.handled = false; s.mutedByUser = false; }

    // ① 取消静音 —— 这就是用户点音量键做的事
    if (m.muted) {
      // 没交互过就取消静音，浏览器会把视频直接暂停（不是静音，是暂停）
      if (!canUnmute()) return;
      s.appliedAt = Date.now();
      m.muted = false;
    }

    // ② 音量。want 已经在 normalize() 里夹到 10%~100% 了；
    //    这里再包一层 try 是因为个别环境设置 volume 会抛异常（jsdom 就是），
    //    不能因为设音量失败就把"取消静音"这半边也一起带崩。
    const want = settings.volume;
    try {
      if (Math.abs((Number(m.volume) || 0) - want) > 0.001) m.volume = want;
    } catch (_) { /* 个别环境不给设，忽略 */ }

    // ③ 顺带把暂停的播起来（默认关，避免满屏视频一起响）
    if (settings.autoPlay && m.paused) safePlay(m);

    if (claim) {
      s.handled = true;
      scheduleRetry(m, s);
    }
  }

  /**
   * 有界重试：站点有时是"先 play，过一会儿再 muted = true"，
   * 只在 play 那一刻抢一次会追不上。所以补几次，但：
   *   · 数量有限（RETRY_AT 就三次），抢不回来就认了，不会没完没了
   *   · 只要用户在这之后按过鼠标/键盘，立刻收手 —— 那是他自己要静音
   */
  function scheduleRetry(m, s) {
    clearTimers(s);
    for (let i = 0; i < RETRY_AT.length; i++) {
      s.timers.push(setTimeout(() => {
        if (!active() || !m.isConnected) return;
        if (!m.muted) return;                      // 已经开着，不用管
        if (lastGestureAt > s.appliedAt) {         // 用户动过手了：那是他自己要静音，收手
          s.mutedByUser = true;
          return;
        }
        s.appliedAt = Date.now();
        m.muted = false;
      }, RETRY_AT[i]));
    }
  }

  /* ==================== 找媒体元素 ==================== */

  /** 连 open shadow DOM 一起找（有些播放器是 web component） */
  function deepMedia(root, depth, out) {
    out = out || [];
    const list = root.querySelectorAll('video,audio');
    for (let i = 0; i < list.length; i++) out.push(list[i]);
    if (depth >= 4) return out;
    const all = root.querySelectorAll('*');
    const cap = Math.min(all.length, 4000);
    for (let i = 0; i < cap; i++) {
      const el = all[i];
      if (el.shadowRoot) deepMedia(el.shadowRoot, depth + 1, out);
    }
    return out;
  }

  /**
   * 扫一遍页面。
   * @param {boolean} includeShadow 是否连 shadow DOM 一起翻（贵，低频做）
   * @param {boolean} force         是否无视 handled 重新处理（改了设置时用）
   */
  function sweep(includeShadow, force) {
    if (!ready) return;
    let list;
    try {
      list = includeShadow ? deepMedia(document, 0, []) : document.querySelectorAll('video,audio');
    } catch (_) { return; }

    const skip = settings.skipPreview;

    /* ① 只读阶段：先把这一轮的几何一次性量完。
     * getBoundingClientRect 会强制重排；要是跟 m.muted = false 这种写入交替着做，
     * 页面上每个视频都会各触发一次重排。量完再写，省下的不是几毫秒而是几十毫秒。 */
    if (skip && list.length) {
      refreshGeo();
      const now = Date.now();
      for (let i = 0; i < list.length; i++) {
        const s = st(list[i]);
        s.deco = computeDecoration(list[i]);
        s.decoAt = now;
      }
    }

    /* ② 写入阶段 */
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      const s = st(m);

      // 装饰/预览视频：账都不记，直接放过
      if (skip && s.deco) continue;

      // 站点换了视频（常见于同一个 <video> 复用）：重置，重新给一轮机会
      const now = srcOf(m);
      if (now && now !== s.src) {
        s.src = now; s.handled = false; s.mutedByUser = false; clearTimers(s);
      }

      // 扫的时候顺手把"用户已经自己静音"这件事记下来。
      // 重试路径记不了这个：用户可能在重试窗口之外才去点的静音键。
      if (s.handled && m.muted && s.appliedAt && lastGestureAt > s.appliedAt) {
        s.mutedByUser = true;
      }

      if (force || shouldTouch(s)) apply(m, false);
    }
  }

  /* ==================== 事件 ==================== */

  function onPlay(e) {
    const m = e.target;
    if (!isMedia(m)) return;
    // 这一轮已经处理过、或者用户已经自己按了静音 —— 都不再插手
    if (!shouldTouch(st(m))) return;
    apply(m, true);
  }

  function onLoadedData(e) {
    const m = e.target;
    if (!isMedia(m)) return;
    // 注意：这里**不** claim。真正"算数"的那一轮留给 play ——
    // 站点经常是"数据就绪之后、开播之前"才把 muted 设上去的，
    // 在这里把机会用掉就会错过。
    if (shouldTouch(st(m))) apply(m, false);
  }

  function onReset(e) {
    const m = e.target;
    if (isMedia(m)) resetMedia(m);
  }

  function bindMediaEvents() {
    // 都用捕获阶段挂在 document 上，这样不用给每个元素单独挂，动态插入的也自动覆盖
    document.addEventListener('play', onPlay, true);
    document.addEventListener('playing', onPlay, true);
    document.addEventListener('loadeddata', onLoadedData, true);
    document.addEventListener('canplay', onLoadedData, true);
    document.addEventListener('loadstart', onReset, true);
    document.addEventListener('emptied', onReset, true);

    // 用户手势：任何一次按下都记一笔（capture + passive，不干扰页面）
    ['pointerdown', 'mousedown', 'keydown', 'touchstart'].forEach((t) => {
      document.addEventListener(t, onGesture, { capture: true, passive: true });
    });
  }

  function bindObserver() {
    try {
      const mo = new MutationObserver(() => { sweep(false, false); });
      mo.observe(document, { childList: true, subtree: true });
    } catch (_) { /* 极端环境下没有 MutationObserver，靠定时扫描兜底 */ }
  }

  function startSweep() {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => {
      if (!active()) return;
      sweepCount += 1;
      sweep(sweepCount % SHADOW_EVERY === 0, false);
    }, SWEEP_MS);
  }

  /* ==================== 设置变化：立刻生效，不用刷新 ==================== */

  function watchSettings() {
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'sync') return;
        // 顺序很重要：**先记旧值，再套用变更**。反过来的话，
        // settings.enabled 已经被覆盖成新值，下面那个比较永远不成立，提示就再也不会弹。
        const before = settings.enabled;
        let touched = false;
        Object.keys(DEFAULTS).forEach((k) => {
          if (changes[k]) { settings[k] = changes[k].newValue; touched = true; }
        });
        if (!touched) return;
        settings = normalize(settings);

        // 开了就立刻对页面上已有的媒体生效；关了只是"不再插手"，
        // **不会**反过来把别人的声音关掉 —— 那太有破坏性了。
        if (active()) sweep(true, false);

        if (before !== settings.enabled && hasMediaOnPage()) {
          toast(settings.enabled ? '已开启自动播放声音' : '已关闭自动播放声音', settings.enabled);
        }
      });
    } catch (_) { /* 没有 storage 权限的环境（如离线测试）就跳过 */ }
  }

  function hasMediaOnPage() {
    try { return document.querySelectorAll('video,audio').length > 0; } catch (_) { return false; }
  }

  /* ==================== 页面提示 ==================== */

  let toastEl = null;
  let toastTimer = 0;

  function toast(text, on) {
    try {
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.setAttribute('data-autosound-ui', 'toast');
        toastEl.style.cssText = [
          'position:fixed',
          'left:50%',
          'top:18px',
          'transform:translateX(-50%)',
          'z-index:2147483647',
          'padding:9px 16px',
          'border-radius:10px',
          'color:#fff',
          'font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif',
          'box-shadow:0 4px 18px rgba(0,0,0,.3)',
          'pointer-events:none',
          'transition:opacity .18s ease',
          'opacity:0'
        ].join(';');
        (document.body || document.documentElement).appendChild(toastEl);
      }
      toastEl.textContent = text;
      toastEl.style.background = on ? 'rgba(22,163,74,.95)' : 'rgba(75,85,99,.95)';
      toastEl.style.opacity = '1';
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { if (toastEl) toastEl.style.opacity = '0'; }, 1700);
    } catch (_) { /* 页面奇怪就算了，提示不是必需品 */ }
  }

  /* ==================== 启动 ==================== */

  function loadSettings(done) {
    try {
      chrome.storage.sync.get(DEFAULTS, (v) => {
        settings = normalize(v);
        ready = true;
        done();
      });
    } catch (_) {
      settings = normalize(null);
      ready = true;
      done();
    }
  }

  function boot() {
    try {
      bindMediaEvents();
      bindObserver();
      watchSettings();
    } catch (_) { /* 忽略 */ }

    loadSettings(() => {
      // 设置读回来之前可能已经有视频开播了，这里补一遍
      sweep(true, false);
      startSweep();
    });
  }

  boot();
})();
