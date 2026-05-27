// B站视频下载器 - Popup Script

document.addEventListener('DOMContentLoaded', async () => {
  const statusDot = document.getElementById('statusDot');
  const statusText = document.getElementById('statusText');
  const videoInfo = document.getElementById('videoInfo');
  const videoTitle = document.getElementById('videoTitle');
  const videoBvid = document.getElementById('videoBvid');
  const downloadBtn = document.getElementById('downloadBtn');
  const refreshBtn = document.getElementById('refreshBtn');

  // 检查当前页面
  async function checkCurrentTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (!tab || !tab.url) {
        setStatus('inactive', '无法获取当前标签页');
        return;
      }

      const url = tab.url;
      const bvidMatch = url.match(/bilibili\.com\/video\/(BV\w+)/);

      if (bvidMatch) {
        const bvid = bvidMatch[1];
        setStatus('active', '已检测到B站视频');

        // 尝试获取视频标题
        try {
          const results = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: () => {
              const title = document.querySelector('.video-title, h1');
              return title ? title.textContent.trim() : document.title.replace('_哔哩哔哩_bilibili', '').trim();
            }
          });

          if (results && results[0] && results[0].result) {
            videoTitle.textContent = results[0].result;
          } else {
            videoTitle.textContent = '（请在视频页面查看）';
          }
        } catch (e) {
          videoTitle.textContent = '（需要在视频页面获取）';
        }

        videoBvid.textContent = bvid;
        videoInfo.classList.add('show');

        downloadBtn.disabled = false;
        downloadBtn.textContent = '在页面中点击下载按钮';
      } else if (url.includes('bilibili.com')) {
        setStatus('active', '已连接B站，请打开视频页面');
        videoInfo.classList.remove('show');
        downloadBtn.disabled = true;
        downloadBtn.textContent = '请先打开视频页面';
      } else {
        setStatus('inactive', '请打开B站视频页面');
        videoInfo.classList.remove('show');
        downloadBtn.disabled = true;
        downloadBtn.textContent = '请先打开B站视频';
      }
    } catch (error) {
      setStatus('inactive', '检测失败: ' + error.message);
    }
  }

  // 设置状态
  function setStatus(type, text) {
    statusDot.className = 'status-dot' + (type === 'active' ? ' active' : '');
    statusText.textContent = text;
  }

  // 刷新按钮
  refreshBtn.addEventListener('click', () => {
    checkCurrentTab();
  });

  // 下载按钮 - 跳转到视频页面
  downloadBtn.addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      // 注入脚本触发下载面板
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => {
            const btn = document.querySelector('.bili-download-btn');
            if (btn) {
              btn.click();
            } else {
              alert('请等待页面加载完成后重试');
            }
          }
        });
        window.close();
      } catch (e) {
        alert('无法操作当前页面，请确保已授予插件权限');
      }
    }
  });

  // 初始化检查
  checkCurrentTab();
});
