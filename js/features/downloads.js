/** Download adapters for the upstream player: local attachment or durable NAS batch. */
import { API, normalizeQuality } from '../constants.js';
import { sanitizeImportedSong } from './playlist.js';
import { showNotification } from './settings.js';

/** One chooser for every single/batch entry point; no parallel NAS action row. */
export function createDownloadController(state, dom, adapters = {}) {
    let selection = null, busy = false;
    const notify = (message, type = 'info') => (adapters.notify || showNotification)(message, type, dom);
    const message = value => { if (dom.downloadChooserMessage) dom.downloadChooserMessage.textContent = value; };
    const setBusy = value => {
        busy = value;
        dom.downloadChooser?.setAttribute?.('aria-busy', String(value));
        dom.downloadChooser?.querySelectorAll('button, select').forEach(control => { control.disabled = value; });
    };
    function open(songs, options = {}) {
        if (busy) return false;
        try {
            const normalized = normalizeDownloadSongs(songs);
            selection = { songs: normalized, ...options };
            dom.downloadChooserSummary.textContent = normalized.length === 1 ? normalized[0].name : `已选择 ${normalized.length} 首歌曲`;
            dom.downloadChooserQuality.value = normalizeQuality(state.playbackQuality);
            message('选择音质和保存位置；NAS 任务关闭页面后仍会继续。');
            if (!dom.downloadChooser.open) dom.downloadChooser.showModal();
            return true;
        } catch (error) { notify(error.message, 'error'); return false; }
    }
    function openList(list) {
        if (list === 'search') {
            const results = state.searchResults || [];
            const indices = [...(state.selectedSearchResults || [])].filter(index => Number.isInteger(index) && results[index]);
            const chosen = indices.length ? indices : results.map((_song, index) => index);
            return open(chosen.map(index => results[index]), {
                results, selected: [...(state.selectedSearchResults || [])], chosen,
                originalSongs: chosen.map(index => results[index])
            });
        }
        return open(list === 'favorites' ? state.favoriteSongs : state.playlistSongs);
    }
    function cancel() {
        if (busy) return;
        selection = null;
        if (dom.downloadChooser.open) dom.downloadChooser.close();
    }
    async function submit(destination, quality = dom.downloadChooserQuality.value) {
        if (!selection || busy || !['local', 'nas'].includes(destination)) return false;
        const snapshot = selection;
        setBusy(true);
        try {
            if (destination === 'nas') {
                message('正在提交到 NAS…');
                await (adapters.enqueue || queueNasSongs)(snapshot.songs, normalizeQuality(quality));
            } else {
                for (let index = 0; index < snapshot.songs.length; index++) {
                    message(`正在接收本机文件 ${index + 1} / ${snapshot.songs.length}…`);
                    await (adapters.local || downloadLocalSong)(snapshot.songs[index], normalizeQuality(quality));
                }
            }
            if (snapshot.results === state.searchResults &&
                snapshot.selected.length === state.selectedSearchResults?.size &&
                snapshot.selected.every(index => state.selectedSearchResults.has(index)) &&
                snapshot.chosen.every((index, offset) => state.searchResults[index] === snapshot.originalSongs[offset])) {
                adapters.resetSelection?.();
            }
            selection = null;
            dom.downloadChooser.close();
            notify(destination === 'nas' ? '已加入 NAS 下载队列' : '文件已交给浏览器保存；批量下载请允许多个文件', 'success');
            return true;
        } catch (error) {
            message(`下载失败：${error.message}${destination === 'nas' ? '。若请求超时，请先查看 NAS 队列确认，避免重复提交。' : '。可重试；批量重试会重新接收此批歌曲。'}`);
            notify(`下载失败：${error.message}`, 'error');
            return false;
        } finally { setBusy(false); }
    }
    dom.downloadChooserForm?.addEventListener('submit', event => {
        event.preventDefault();
        return submit(event.submitter?.value);
    });
    dom.downloadChooserCancel?.addEventListener('click', cancel);
    dom.downloadChooser?.addEventListener('cancel', event => { if (busy) event.preventDefault(); else selection = null; });
    dom.downloadChooser?.addEventListener('close', () => { if (!busy) selection = null; });
    document.querySelectorAll('[data-download-list]').forEach(button => {
        button.addEventListener('click', event => {
            event.preventDefault(); event.stopPropagation();
            openList(button.dataset.downloadList);
        });
    });
    return { open, openList, submit, cancel };
}

export function normalizeDownloadSongs(songs) {
    if (!Array.isArray(songs) || !songs.length) throw new Error('请选择歌曲');
    const normalized = songs.map(sanitizeImportedSong);
    if (normalized.some(song => !song?.id || !song.source || song.source === 'all')) {
        throw new Error('歌曲缺少标识或具体音源，请重新搜索');
    }
    return normalized;
}

export async function queueNasSongs(songs, quality = '320') {
    const client = window.SolaraDownloads || globalThis.SolaraNas.createDownloadsClient();
    return client.enqueue(normalizeDownloadSongs(songs), normalizeQuality(quality));
}

export function deliverAttachment(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    try { link.click(); } finally {
        link.remove();
        // Delay release: Safari may not have consumed the object URL at click return.
        const timer = setTimeout(() => URL.revokeObjectURL(url), 60000);
        timer.unref?.();
    }
}

export async function downloadLocalSong(song, quality = '320', { deliver = deliverAttachment } = {}) {
    const audioData = await API.fetchJson(API.getSongUrl(song, normalizeQuality(quality)));
    if (!audioData || typeof audioData.url !== 'string' || !audioData.url) throw new Error('无法获取下载地址');
    let extension = 'mp3';
    try {
        extension = new URL(audioData.url).pathname.match(/\.(mp3|flac|m4a|aac|ogg|wav|ape)$/i)?.[1]?.toLowerCase() || extension;
    } catch (_) { throw new Error('音频地址格式错误'); }
    const artist = Array.isArray(song.artist) ? song.artist.join(', ') : (song.artist || '未知艺术家');
    const filename = `${song.name || '未知歌曲'} - ${artist}.${extension}`.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
    let picUrl = song.pic || '';
    if (!picUrl && song.pic_id) {
        if (/^(https?:)?\/\//.test(String(song.pic_id))) picUrl = song.pic_id;
        else {
            try { picUrl = (await API.fetchJson(API.getPicUrl(song)))?.url || ''; } catch (_) { /* artwork is optional */ }
        }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 300000);
    try {
        const response = await fetch('/api/download', {
            method: 'POST', signal: controller.signal,
            headers: { 'Content-Type': 'application/json', Accept: 'audio/*, application/octet-stream' },
            body: JSON.stringify({ url: audioData.url, filename, song, picUrl })
        });
        if (!response.ok || /json|text\//i.test(response.headers.get('content-type') || '')) {
            let message = `下载失败 (${response.status})`;
            try { message = (await response.json()).error || message; } catch (_) { /* not a JSON error */ }
            throw new Error(message);
        }
        const blob = await response.blob();
        if (!blob.size) throw new Error('服务端返回空文件，请重试');
        const disposition = response.headers.get('content-disposition') || '';
        let deliveredName = filename;
        const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
        const plain = disposition.match(/filename="([^"]+)"/i);
        try { deliveredName = encoded ? decodeURIComponent(encoded[1]) : (plain?.[1] || filename); } catch (_) { /* fallback name */ }
        deliver(blob, deliveredName.replace(/[\\/\x00-\x1f]/g, '_'));
        return { filename: deliveredName, bytes: blob.size };
    } catch (error) {
        if (controller.signal.aborted) throw new Error('本机下载超时，请检查连接后重试');
        throw error;
    } finally { clearTimeout(timer); }
}
