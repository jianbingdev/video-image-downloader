/* 自动播放声音 —— 后台（合并进视频图片下载器后的版本）
 *
 * 只处理快捷键 Alt+Shift+A。
 *
 * 刻意不画工具栏角标：那个位置留给「有新版本」的 ↑。
 * 两个功能抢同一个 setBadgeText 会互相覆盖 —— 声音开着时盖掉更新提醒，
 * 或者更新提醒把声音状态盖掉，两头都不准。
 */
(function () {
  try {
    chrome.commands.onCommand.addListener(async (cmd) => {
      if (cmd !== 'toggle-autoplay') return;
      try {
        const v = await chrome.storage.sync.get({ enabled: true });
        await chrome.storage.sync.set({ enabled: !v.enabled });
      } catch (_) { /* 存不下就放弃，不影响页面 */ }
    });
  } catch (_) { /* 没有 commands 权限时忽略 */ }
})();
