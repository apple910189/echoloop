// 點工具列圖示 → 開關頁面上的 EchoLoop 面板（DarkMode 式一鍵切換）
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id || !tab.url || !tab.url.includes('youtube.com')) return;
  chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: () => {
      if (window.__echoloopTogglePanel) window.__echoloopTogglePanel();
    },
  });
});
