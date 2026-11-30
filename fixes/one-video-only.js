/* 千川素材列表：同一时间只允许一个视频在播。
 *
 * 站点的预览是 hover 即播、移开不管，划一圈下来能有好几个同时响。
 * 与其去追"鼠标什么时候离开"（预览是动态创建的，宿主节点也不固定，追不准），
 * 不如换个更硬的规则：**只要有新的开始播，就把其他正在播的全停掉**。
 *
 * 这个规则不依赖 DOM 结构，也不依赖鼠标轨迹，预览换成什么实现都成立。
 *
 * 'play' 事件不冒泡，但捕获阶段能拿到 document 上所有 video 的 play，
 * 所以一个监听就够了，不用去给每个 video 绑。
 */
(function () {
  'use strict';

  function pauseOthers(current) {
    var list;
    try { list = document.getElementsByTagName('video'); } catch (_) { return; }
    for (var i = 0; i < list.length; i++) {
      var other = list[i];
      if (!other || other === current) continue;
      if (other.paused) continue;
      try { other.pause(); } catch (_) {}
    }
  }

  document.addEventListener('play', function (e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    pauseOthers(v);
  }, true);

  /* 有些播放器是先 play() 再改 src，play 事件可能早于真正开播；
   * 补一次 playing（真正出画面那一刻），防止两个都卡在"已 play 未出画"的状态里。 */
  document.addEventListener('playing', function (e) {
    var v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    pauseOthers(v);
  }, true);
})();
