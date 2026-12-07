(function (root, factory) {
    const helpers = factory();
    if (typeof module === 'object' && module.exports) module.exports = helpers;
    else root.SolaraNas = helpers;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    'use strict';
    function formatBytes(bytes) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '大小未知';
        if (bytes === 0) return '0 B';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
        return `${Number((bytes / 1024 ** Math.max(0, index)).toFixed(1))} ${units[Math.max(0, index)]}`;
    }
    function validateJobs(jobs) {
        if (!Array.isArray(jobs)) throw new Error('下载任务响应格式错误');
        return jobs.map(job => {
            if (!job || typeof job.id !== 'string' || !['queued', 'downloading', 'completed', 'failed'].includes(job.status)) {
                throw new Error('下载任务状态格式错误');
            }
            const progress = typeof job.progress === 'number' && Number.isFinite(job.progress) && job.progress >= 0 && job.progress <= 100
                ? job.progress : null;
            return { ...job, progress };
        });
    }
    async function requestJson(url, options = {}, timeout = 20000, fetcher = globalThis.fetch) {
        const controller = new AbortController();
        const parentSignal = options.signal;
        const abort = () => controller.abort();
        if (parentSignal?.aborted) abort();
        parentSignal?.addEventListener('abort', abort, { once: true });
        const timer = setTimeout(abort, timeout);
        try {
            const response = await fetcher(url, { ...options, signal: controller.signal, headers: { Accept: 'application/json', ...options.headers } });
            const text = await response.text();
            let data;
            try { data = JSON.parse(text); } catch (_) {
                throw new Error(response.ok ? '数据格式错误（非 JSON 响应）' : `请求失败 (${response.status})：非 JSON 响应`);
            }
            if (!response.ok || data?.error) {
                throw new Error(typeof data?.error === 'string' ? data.error : `请求失败 (${response.status})`);
            }
            return data;
        } catch (error) {
            if (controller.signal.aborted && !parentSignal?.aborted) throw new Error('请求超时，请检查连接后重试');
            throw error;
        } finally {
            clearTimeout(timer);
            parentSignal?.removeEventListener('abort', abort);
        }
    }
    function createDownloadsClient(request = requestJson) {
        return {
            async enqueue(songs, quality = '320') {
                if (!Array.isArray(songs) || !songs.length || songs.some(song => !song || typeof song.name !== 'string' || !String(song.id ?? '').trim())) {
                    throw new Error('请选择有效歌曲');
                }
                if (songs.some(song => !song.source || song.source === 'all')) throw new Error('歌曲缺少具体音源，请重新搜索');
                const data = await request('/api/downloads', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ songs, quality: ['128', '192', '320', '999'].includes(String(quality)) ? String(quality) : '320' })
                });
                return validateJobs(data.jobs);
            },
            async list() {
                const data = await request('/api/downloads');
                return { jobs: validateJobs(data.jobs), directory: typeof data.directory === 'string' ? data.directory : '' };
            },
            async retry(id) {
                return request(`/api/downloads/${encodeURIComponent(id)}/retry`, { method: 'POST' });
            }
        };
    }
    function normalizeSources(sources) {
        if (!Array.isArray(sources)) throw new Error('音源列表响应格式错误');
        const result = [{ value: 'all', label: '全部' }];
        const seen = new Set(['all']);
        for (const source of sources) {
            if (!source || !/^[a-z][a-z0-9_-]*$/.test(source.value) || typeof source.label !== 'string' || seen.has(source.value)) continue;
            seen.add(source.value);
            result.push({ value: source.value, label: source.label });
        }
        return result;
    }
    function selectSource(value, sources) {
        return sources.some(source => source.value === value) ? value : 'all';
    }
    function radarSource(sources) {
        return sources.find(source => source.value === 'netease')?.value || sources.find(source => source.value !== 'all')?.value || null;
    }
    function clampSeek(time, duration) {
        return Number.isFinite(time) && Number.isFinite(duration) && duration > 0 ? Math.max(0, Math.min(time, duration)) : null;
    }
    function parseLrc(text) {
        if (typeof text !== 'string') return [];
        const timed = [], plain = [];
        for (const line of text.split(/\r?\n/)) {
            const stamps = [...line.matchAll(/\[(\d+):(\d{2})(?:\.(\d{1,3}))?\]/g)];
            const content = line.replace(/\[[^\]]*\]/g, '').trim();
            if (!content) continue;
            if (!stamps.length) plain.push({ time: 0, text: content });
            for (const stamp of stamps) {
                if (Number(stamp[2]) < 60) timed.push({ time: Number(stamp[1]) * 60 + Number(stamp[2]) + Number((stamp[3] || '').padEnd(3, '0')) / 1000, text: content });
            }
        }
        return timed.length ? timed.sort((a, b) => a.time - b.time) : plain;
    }
    function escapeHtml(value) {
        return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
    }
    return { escapeHtml, formatBytes, validateJobs, requestJson, createDownloadsClient, normalizeSources, selectSource, radarSource, clampSeek, parseLrc };
});

// Only server snapshots are rendered. No client progress simulation or media URL preflight.
(function () {
    'use strict';
    if (typeof document === 'undefined') return;
    const mount = () => {
        const panel = document.getElementById('downloadsPanel');
        if (!panel) return;
        const helpers = window.SolaraNas;
        const client = helpers.createDownloadsClient();
        const list = document.getElementById('downloadsList');
        const message = document.getElementById('downloadsMessage');
        const directory = document.getElementById('downloadsDirectory');
        const summary = document.getElementById('downloadsSummary');
        const refreshButton = document.getElementById('downloadsRefresh');
        let jobs = [], timer = null, epoch = 0, submitting = false, refreshing = false;
        const statusLabels = { queued: '排队中', downloading: '下载中', completed: '已完成', failed: '失败' };
        const text = (tag, value, className) => {
            const element = document.createElement(tag);
            element.textContent = value;
            if (className) element.className = className;
            return element;
        };
        const setMessage = (value, error = false) => {
            message.textContent = value;
            message.classList.toggle('is-error', error);
        };
        function render() {
            const active = jobs.filter(job => job.status === 'queued' || job.status === 'downloading').length;
            summary.textContent = jobs.length ? `${jobs.length} 项记录 · ${active} 项进行中` : '尚无下载任务。从搜索结果、播放列表或收藏选择「下载到 NAS」。';
            const existingFocus = document.activeElement?.dataset?.retryId;
            list.replaceChildren(...jobs.map(job => {
                const item = document.createElement('li');
                item.className = `download-job download-job--${job.status}`;
                const heading = text('div', '', 'download-job__heading');
                heading.append(text('strong', job.name || '未知歌曲'), text('span', statusLabels[job.status], 'download-job__status'));
                const artist = Array.isArray(job.artist) ? job.artist.join(' / ') : (job.artist || '未知艺术家');
                item.append(heading, text('div', `${artist} · ${job.source || '未知音源'}`, 'download-job__meta'));
                const progress = text('div', job.progress === null ? '进度未知' : `${Number(job.progress.toFixed(1))}%`, 'download-job__progress');
                if (job.progress !== null) {
                    const bar = document.createElement('progress');
                    bar.max = 100;
                    bar.value = job.progress;
                    bar.setAttribute('aria-label', `${job.name || '歌曲'} 下载进度`);
                    progress.prepend(bar);
                }
                item.append(progress);
                if (job.status === 'completed') {
                    item.append(text('div', `${job.filename || '文件名未返回'} · ${helpers.formatBytes(job.bytes)}`, 'download-job__filename'));
                }
                if (job.error) item.append(text('p', String(job.error), 'download-job__error'));
                if (Array.isArray(job.warnings) && job.warnings.length) {
                    item.append(text('p', `提示：${job.warnings.map(String).join('；')}`, 'download-job__warning'));
                }
                const date = new Date(job.updatedAt || job.createdAt);
                if (!Number.isNaN(date.getTime())) item.append(text('small', `更新于 ${date.toLocaleString()}`, 'download-job__meta'));
                if (job.sha256) {
                    const details = document.createElement('details');
                    details.append(text('summary', 'SHA-256 校验值'), text('code', String(job.sha256)));
                    item.append(details);
                }
                if (job.status === 'failed') {
                    const retry = text('button', '重试失败任务');
                    retry.type = 'button';
                    retry.dataset.retryId = job.id;
                    retry.addEventListener('click', async () => {
                        retry.disabled = true;
                        retry.textContent = '正在提交…';
                        ++epoch;
                        try {
                            await client.retry(job.id);
                            setMessage('重试已提交，正在刷新服务端状态');
                            await refresh();
                        } catch (error) {
                            setMessage(`重试失败：${error.message}`, true);
                        } finally {
                            retry.disabled = false;
                            retry.textContent = '重试失败任务';
                        }
                    });
                    item.append(retry);
                }
                return item;
            }));
            if (existingFocus) [...list.querySelectorAll('[data-retry-id]')].find(button => button.dataset.retryId === existingFocus)?.focus();
        }
        function schedule() {
            clearTimeout(timer);
            if (panel.open && !document.hidden) timer = setTimeout(refresh, 3000);
        }
        async function refresh() {
            const requestEpoch = ++epoch;
            refreshing = true;
            refreshButton.disabled = true;
            try {
                const snapshot = await client.list();
                if (requestEpoch !== epoch) return false;
                jobs = snapshot.jobs;
                directory.textContent = snapshot.directory ? `保存位置：${snapshot.directory}` : '保存位置由服务端配置';
                render();
                setMessage(`已同步服务端 · ${new Date().toLocaleTimeString()}`);
                return true;
            } catch (error) {
                if (requestEpoch === epoch) setMessage(`同步失败：${error.message}。以下保留上次状态，可点击刷新重试。`, true);
                return false;
            } finally {
                if (requestEpoch === epoch) { refreshing = false; refreshButton.disabled = false; }
                schedule();
            }
        }
        function open() {
            if (!panel.open) panel.showModal();
            if (!refreshing) refresh();
        }
        window.SolaraDownloads = {
            open, refresh,
            async enqueue(songs, quality = '320') {
                open();
                if (submitting) throw new Error('正在提交上一批任务，请稍候');
                submitting = true;
                ++epoch; // Invalidate a list snapshot started before this submission.
                setMessage('正在提交到 NAS 服务端…');
                try {
                    const accepted = await client.enqueue(songs, quality);
                    const ids = new Set(accepted.map(job => job.id));
                    jobs = [...accepted, ...jobs.filter(job => !ids.has(job.id))];
                    render();
                    setMessage(`服务端已接收 ${accepted.length} 项任务，关闭页面后仍会继续下载`);
                    await refresh();
                    return accepted;
                } catch (error) {
                    setMessage(`提交失败：${error.message}。若请求超时，请先刷新队列确认是否已接收，避免重复提交。`, true);
                    throw error;
                } finally {
                    submitting = false;
                    refreshing = false;
                    refreshButton.disabled = false;
                    schedule();
                }
            }
        };
        document.querySelectorAll('[data-open-downloads]').forEach(button => button.addEventListener('click', open));
        refreshButton.addEventListener('click', refresh);
        document.getElementById('downloadsClose').addEventListener('click', () => panel.close());
        panel.addEventListener('click', event => { if (event.target === panel) panel.close(); });
        panel.addEventListener('close', () => clearTimeout(timer));
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) clearTimeout(timer);
            else if (panel.open) refresh();
        });
        const lyricsToggle = document.getElementById('lyricsToggle');
        lyricsToggle?.addEventListener('click', () => {
            const expanded = document.getElementById('mainContainer').classList.toggle('lyrics-forced-open');
            lyricsToggle.setAttribute('aria-pressed', String(expanded));
            if (window.__SOLARA_IS_MOBILE && typeof window.toggleMobileInlineLyrics === 'function') window.toggleMobileInlineLyrics();
        });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
})();
