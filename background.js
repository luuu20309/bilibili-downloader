// B站视频下载器 - Background Service Worker

// 处理来自 content script 的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'download') {
    handleDownload(request.url, request.filename, request.referer)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true; // 保持消息通道开启
  }

  if (request.action === 'downloadBlob') {
    handleBlobDownload(request.data, request.filename)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }
});

// 处理下载
async function handleDownload(url, filename, referer) {
  try {
    // 使用 chrome.downloads API
    const downloadId = await chrome.downloads.download({
      url: url,
      filename: filename,
      saveAs: false,
      headers: [
        { name: 'Referer', value: referer || 'https://www.bilibili.com' },
        { name: 'Origin', value: 'https://www.bilibili.com' }
      ]
    });

    console.log('[B站下载器] 下载已开始, ID:', downloadId);
    return { success: true, downloadId: downloadId };
  } catch (error) {
    console.error('[B站下载器] 下载失败:', error);
    return { success: false, error: error.message };
  }
}

// 处理 Blob 下载
async function handleBlobDownload(dataUrl, filename) {
  try {
    const downloadId = await chrome.downloads.download({
      url: dataUrl,
      filename: filename,
      saveAs: false
    });
    return { success: true, downloadId: downloadId };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// 监听下载状态变化
chrome.downloads.onChanged.addListener((downloadDelta) => {
  if (downloadDelta.state) {
    console.log('[B站下载器] 下载状态:', downloadDelta.state.current);
  }
});

// 安装时的初始化
chrome.runtime.onInstalled.addListener(() => {
  console.log('[B站下载器] 插件已安装');
});
