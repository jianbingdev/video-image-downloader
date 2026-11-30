/* 千川素材预览：鼠标移开后视频不暂停，会一直播下去。
 *
 * 站点自己只在 hover 开始时 play，移开时没有对应的 pause，
 * 于是鼠标划过去一次，那个视频就一直响。
 *
 * 这里补上这个缺口，但**只管预览浮层**（类名带 media-preview 的容器），
 * 用户主动打开的主播放器不在这个范围里，不会被误暂停。
 *
 * 为什么用 mouseout 而不是 mouseleave：
 * 预览里的 video 是每次悬停动态创建的，没法在它出生时逐个绑监听；
 * mouseout 冒泡（捕获阶段也能拿到），一个监听覆盖所有。
 * relatedTarget 还落在 video 内部时（比如从画面上移到进度条）不算离开。
 */
(function () {
  'use strict';

  var PREVIEW_SEL = '[class*="media-preview"],[class*="mediaPreview"],[class*="MediaPreview"]';

  function inPreview(el) {
    try { return !!(el && el.closest && el.closest(PREVIEW_SEL)); } catch (_) { return false; }
  }

  function pause(v) {
    if (!v || v.paused) return;
    try { v.pause(); } catch (_) {}
  }

  /* ① 鼠标从 video 本身移出去 */
  document.addEventListener('mouseout', function (e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (!inPreview(v)) return;
    if (e.relatedTarget && v.contains(e.relatedTarget)) return;   // 还在播放器内部
    pause(v);
  }, true);

  /* ② 鼠标离开的是包着 video 的那层容器（有些播放器在容器上盖了层遮罩） */
  document.addEventListener('mouseout', function (e) {
    var box = e.target;
    if (!box || box.tagName === 'VIDEO' || !box.querySelector) return;
    if (!inPreview(box)) return;
    var v = box.querySelector('video');
    if (!v) return;
    var to = e.relatedTarget;
    if (to && box.contains(to)) return;
    pause(v);
  }, true);
})();
