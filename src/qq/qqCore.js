// QQ 橋接（QQ 開放平台官方機器人，單聊 + 群聊 @機器人，共享記憶並區分來源與成員）。
import { ImessageBridgeCore } from '../imessage/imessageCore.js';
import { now } from '../chatbridge/baseCore.js';
import { bytesToB64 } from '../wechat/ilinkClient.js';
import {
    fetchAccessToken, qqCall, qqVerify, qqValidationReply, parseC2c, parseGroup, isPassiveExpired,
    FileType, PASSIVE_WINDOW_MS, PASSIVE_MAX,
} from './qqApi.js';

const randomToken = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => b.toString(16).padStart(2, '0')).join('');
const randomCode = () => String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));

function memberLabel(openid, names) {
    const saved = names?.[openid];
    if (saved) return saved;
    const tail = String(openid || '').replace(/[^A-Za-z0-9]/g, '').slice(-4).toUpperCase();
    return tail ? `成员${tail}` : '群成员';
}

function withSourceTag(m, tag) {
    const text = String(m.text || '').trim();
    const voiceText = String(m.voiceText || '').trim();
    if (text.startsWith('/') || text.startsWith('／')) return m;
    if (text) {
        return {
            ...m,
            text: `${tag} ${text}`,
            ...(voiceText ? { voiceText: `${tag} ${voiceText}` } : {}),
        };
    }
    if (voiceText) {
        return { ...m, voiceText: `${tag} ${voiceText}` };
    }
    if (m.mediaUrls?.length) {
        return { ...m, text: tag };
    }
    return m;
}

export class QqBridgeCore extends ImessageBridgeCore {
    constructor(storage, env, hooks) {
        super(storage, env, hooks, { prefix: '/qq', label: 'QQ', logPrefix: 'qq' });
    }

    async handleChannel(method, path, query, body) {
        switch (`${method} ${path}`) {
            case 'POST /qq/setup': return this.setup(body || {});
            case 'POST /qq/unbind': return this.unbind();
            case 'POST /qq/test': return this.sendTest();
            case 'POST /qq/rebind': return this.rebind();
            default: return null;
        }
    }

    _webhookUrl(acc, inboxId) {
        return `${acc.publicBase}/qq/hook/${encodeURIComponent(inboxId)}/${acc.hookToken}`;
    }

    async channelStatus() {
        const [acc, inboxId, lastUserAt] = await Promise.all([this.s.get('acc'), this.s.get('inbox'), this.s.get('lastUserAt')]);
        return {
            bound: !!acc,
            appId: acc?.appId || '',
            linked: !!acc?.userOpenid,
            bindCode: acc && !acc.userOpenid ? acc.bindCode : '',
            webhookUrl: acc && inboxId ? this._webhookUrl(acc, inboxId) : '',
            verifiedAt: acc?.verifiedAt || 0,
            lastUserAt: lastUserAt || 0,
        };
    }

    async setup(body) {
        const appId = String(body.appId || '').trim();
        const appSecret = String(body.appSecret || '').trim();
        if (!appId || !appSecret) return { status: 400, json: { error: 'appId / appSecret required' } };
        if (!body.publicBase) return { status: 400, json: { error: 'publicBase required' } };
        let tok;
        try { tok = await fetchAccessToken(appId, appSecret); } catch (e) {
            return { status: 400, json: { error: String(e?.message || e) } };
        }
        const prev = (await this.s.get('acc')) || {};
        const same = prev.appId === appId;
        const acc = {
            appId, appSecret,
            hookToken: same && prev.hookToken ? prev.hookToken : randomToken(),
            publicBase: String(body.publicBase).replace(/\/+$/, ''),
            userOpenid: same ? (prev.userOpenid || '') : '',
            bindCode: same && prev.bindCode ? prev.bindCode : randomCode(),
            verifiedAt: same ? (prev.verifiedAt || 0) : 0,
            createdAt: prev.createdAt || now(),
        };
        await this.s.put('acc', acc);
        await this.s.put('qqToken', tok);
        const inboxId = await this.s.get('inbox');
        return { json: { ok: true, webhookUrl: this._webhookUrl(acc, inboxId), bindCode: acc.userOpenid ? '' : acc.bindCode, linked: !!acc.userOpenid } };
    }

    async rebind() {
        const acc = await this.s.get('acc');
        if (!acc) return { status: 400, json: { error: 'not set up' } };
        acc.userOpenid = '';
        acc.bindCode = randomCode();
        await this.s.put('acc', acc);
        await Promise.all(['qqReply', 'qqGroups'].map((k) => this.s.delete(k)));
        return { json: { ok: true, bindCode: acc.bindCode } };
    }

    async unbind() {
        await Promise.all(['acc', 'qqToken', 'qqReply', 'qqGroups', 'qqNames', 'pending', 'pendingSince', 'seen'].map((k) => this.s.delete(k)));
        await this.hooks.schedule(null);
        return { json: { ok: true } };
    }

    async sendTest() {
        const opened = await this.openChannel({ forceC2c: true });
        if (!opened?.chan) return { status: 400, json: { ok: false, error: opened?.reason || 'not set up' } };
        try {
            await opened.chan.sendText('糯叽机已连接 QQ。直接回这条消息就能和角色聊天，发「/切换」换角色。');
            return { json: { ok: true } };
        } catch (e) {
            return { status: 502, json: { ok: false, error: String(e?.message || e) } };
        }
    }

    async _token(acc) {
        const t = await this.s.get('qqToken');
        if (t?.token && t.expiresAt - now() > 120000) return t.token;
        const fresh = await fetchAccessToken(acc.appId, acc.appSecret);
        await this.s.put('qqToken', fresh);
        return fresh.token;
    }

    // ---------- 發送通道 ----------
    _chanFor(acc, opts = {}) {
        const base = super._chanFor({ ...acc, provider: null });
        const self = this;
        const explicitGroup = opts?.groupOpenid || '';

        async function resolveTarget() {
            const ctx = await self.s.get('qqReply');
            const g = opts?.forceC2c ? '' : (explicitGroup || ctx?.groupOpenid || '');
            return {
                ctx,
                isGroup: !!g,
                groupOpenid: g,
                path: g ? `/v2/groups/${encodeURIComponent(g)}` : `/v2/users/${encodeURIComponent(acc.userOpenid)}`,
            };
        }

        async function send(body) {
            const { ctx, isGroup, groupOpenid, path } = await resolveTarget();
            console.log('[qq-send] target:', JSON.stringify({ isGroup, path, hasMsgId: !!ctx?.msgId, used: ctx?.used }));
            try {
                const token = await self._token(acc);
                const sameTarget = isGroup ? ctx?.groupOpenid === groupOpenid : !ctx?.groupOpenid;
                if (sameTarget && ctx?.msgId && now() - ctx.at < PASSIVE_WINDOW_MS && (ctx.used || 0) < PASSIVE_MAX) {
                    const seq = (ctx.used || 0) + 1;
                    try {
                        const payload = {
                            ...body,
                            msg_id: ctx.msgId,
                            msg_seq: seq,
                        };
                        const r = await qqCall(token, 'POST', `${path}/messages`, payload);
                        await self.s.put('qqReply', { ...ctx, used: seq });
                        console.log('[qq-send] passive ok:', JSON.stringify(r));
                        return r;
                    } catch (e) {
                        console.log('[qq-send] passive err:', e?.code, e?.status, e?.message);
                        if (!isPassiveExpired(e)) throw e;
                        await self.s.put('qqReply', { ...ctx, used: PASSIVE_MAX });
                    }
                }
                const r = await qqCall(token, 'POST', `${path}/messages`, {
                    ...body,
                    msg_seq: Math.floor(Math.random() * 1e6) + 1,
                });
                console.log('[qq-send] active ok:', JSON.stringify(r));
                return r;
            } catch (e) {
                console.log('[qq-send] FINAL ERROR:', e?.code, e?.status, e?.message);
                throw e;
            }
        }

        async function upload(path, fileType, extra) {
            const token = await self._token(acc);
            const up = await qqCall(token, 'POST', `${path}/files`, { file_type: fileType, srv_send_msg: false, ...extra });
            if (!up?.file_info) throw new Error('QQ upload: no file_info');
            return up.file_info;
        }
        async function sendMedia(fileType, url, bytes) {
            const { path } = await resolveTarget();
            let fileInfo = null;
            let firstErr = null;
            if (bytes?.length) {
                try { fileInfo = await upload(path, fileType, { file_data: bytesToB64(bytes) }); } catch (e) { firstErr = e; }
            }
            if (!fileInfo) {
                try { fileInfo = await upload(path, fileType, { url }); } catch (e) { throw firstErr || e; }
            }
            return await send({ msg_type: 7, media: { file_info: fileInfo } });
        }
        async function bytesOf(ref) {
            const local = await self.loadSticker(ref);
            if (local) return local.bytes;
            if (!/^https?:\/\//i.test(String(ref || ''))) return null;
            try {
                const res = await fetch(ref);
                if (!res.ok) return null;
                const b = new Uint8Array(await res.arrayBuffer());
                return b.length && b.length <= 20 * 1024 * 1024 ? b : null;
            } catch { return null; }
        }

        return {
            budget: PASSIVE_MAX,
            takeNew: base.takeNew,
            sendText: (text) => send({ msg_type: 0, content: text }),
            sendSticker: async (url) => sendMedia(FileType.IMAGE, await self._mediaUrl(acc, url), await bytesOf(url)),
            sendVideo: async (url) => sendMedia(FileType.VIDEO, await self._mediaUrl(acc, url), await bytesOf(url)),
            async sendVoice(mp3, label) {
                const id = await self._putPublic(mp3, 'audio/mpeg', 'mp3');
                const url = self._pubUrl(acc, await self.s.get('inbox'), id);
                try {
                    await sendMedia(FileType.VOICE, url, mp3);
                } catch (e) {
                    console.log('[qq] voice as voice failed, send as file:', e?.message);
                    await sendMedia(FileType.FILE, `${url}?name=${encodeURIComponent(`${label || 'voice'}.mp3`)}`, mp3);
                }
            },
            async typing(on) {
                if (!on || this._typed) return;
                this._typed = true;
                try {
                    const { ctx, isGroup } = await resolveTarget();
                    if (!isGroup && ctx?.msgId && now() - ctx.at < PASSIVE_WINDOW_MS && (ctx.used || 0) < PASSIVE_MAX - 1) {
                        await send({ msg_type: 6, input_notify: { input_type: 1, input_second: 60 } });
                    }
                } catch { /* ignore */ }
            },
        };
    }

    async openChannel(opts = {}) {
        const acc = await this.s.get('acc');
        if (!acc) return { reason: 'not set up' };
        if (!acc.userOpenid) return { reason: 'not linked' };
        const forceC2c = !!(opts?.proactive || opts?.forceC2c);
        return { chan: this._chanFor(acc, { forceC2c }) };
    }

    // ---------- 群聊綁定與認人指令 ----------
    async _handleGroupCommand(acc, m, groups) {
        const raw = String(m.text || '').trim();
        const compact = raw.replace(/\s+/g, '');
        const chan = this._chanFor(acc, { groupOpenid: m.groupOpenid });

        const bindCmd = /^[\/／](?:绑定群|綁定群|绑定|綁定)(?:\s*(.*))?$/i.exec(raw);
        const isCodeMatch = !acc.userOpenid && acc.bindCode && compact === acc.bindCode;
        if (bindCmd || isCodeMatch) {
            if (!acc.userOpenid && !isCodeMatch) {
                await chan.sendText(`还没完成私聊绑定呢，先发「${acc.bindCode}」把账号和本群一起绑定吧～`);
                return true;
            }
            let curAcc = acc;
            if (isCodeMatch) {
                curAcc = { ...acc, userOpenid: m.openid, bindCode: '' };
                await this.s.put('acc', curAcc);
            }
            const nextGroups = { ...(groups || {}), [m.groupOpenid]: true };
            await this.s.put('qqGroups', nextGroups);

            const inlineName = bindCmd ? String(bindCmd[1] || '').trim().replace(/[\r\n\[\]]/g, '').slice(0, 20) : '';
            if (inlineName) {
                const names = (await this.s.get('qqNames')) || {};
                names[m.openid] = inlineName;
                await this.s.put('qqNames', names);
                await chan.sendText(`群聊绑定成功，顺便记住你是「${inlineName}」啦！现在可以直接 @我 聊天，其他人发「/我是 名字」就能认脸～`);
            } else {
                await chan.sendText('群聊绑定成功！现在可以直接 @我 聊天啦～群里每个人发「/我是 你的名字」就能区分谁是谁。');
            }
            return true;
        }

        if (!groups?.[m.groupOpenid]) {
            await chan.sendText('这个群还没绑定呢，在群里 @我 发送「/绑定群」就能激活聊天～');
            return true;
        }

        const setMatch = /^[\/／](?:我是|改名|名字)(?:\s*(.*))?$/i.exec(raw);
        if (setMatch) {
            const name = String(setMatch[1] || '').trim().replace(/[\r\n\[\]]/g, '').slice(0, 20);
            if (!name) {
                await chan.sendText('用法：@我 /我是 你的名字（例如：/我是 小诺）');
                return true;
            }
            const names = (await this.s.get('qqNames')) || {};
            names[m.openid] = name;
            await this.s.put('qqNames', names);
            await chan.sendText(`记住啦，以后群里看到你就记成「${name}」～`);
            return true;
        }

        if (/^[\/／](?:成员|成員|名单|名單)$/i.test(raw)) {
            const names = (await this.s.get('qqNames')) || {};
            const list = Object.entries(names).map(([id, n], i) => `${i + 1}. ${n}（${String(id).slice(-4).toUpperCase()}）`);
            const msg = list.length
                ? `已登记的群成员：\n${list.join('\n')}\n\n发送「/我是 新名字」可以随时改名。`
                : '还没有人登记名字呢，发「/我是 你的名字」就能认脸啦。';
            await chan.sendText(msg);
            return true;
        }

        return false;
    }

    // ---------- webhook ----------
    async webhook(token, headers, raw) {
        const acc = await this.s.get('acc');
        if (!acc || token !== acc.hookToken) return { status: 404, json: { error: 'not found' } };
        let body;
        try { body = JSON.parse(raw); } catch { return { status: 400, json: { error: 'invalid json' } }; }
        if (body?.op === 13) {
            await this.s.put('acc', { ...acc, verifiedAt: now() });
            return { json: await qqValidationReply(acc.appSecret, body.d) };
        }
        if (!(await qqVerify(acc.appSecret, headers, raw))) return { status: 401, json: { error: 'bad signature' } };
        const ack = { json: { op: 12 } };
        if (body?.op !== 0) return ack;
        const eventId = String(body?.id || '');
        console.log('[qq-hook] event:', body?.t, 'id:', eventId);

        if (body?.t === 'C2C_MESSAGE_CREATE') {
            const m = parseC2c(body.d);
            if (!m.openid) return ack;

            if (!acc.userOpenid) {
                if (m.text.replace(/\s+/g, '') !== acc.bindCode) return ack;
                const next = { ...acc, userOpenid: m.openid, bindCode: '' };
                await this.s.put('acc', next);
                await this.s.put('qqReply', { msgId: m.id, eventId, at: now(), used: 0, groupOpenid: '' });
                await this._chanFor(next, { forceC2c: true }).sendText('绑定成功。私聊可直接聊天；把机器人拉进群后在群里 @我 发「/绑定群」即可激活群聊。').catch(() => {});
                return ack;
            }
            if (m.openid !== acc.userOpenid) return ack;

            await this.s.put('qqReply', { msgId: m.id, eventId, at: now(), used: 0, groupOpenid: '' });
            await this._enqueue([withSourceTag(m, '[QQ私聊]')]);
            return ack;
        }

        if (body?.t === 'GROUP_AT_MESSAGE_CREATE') {
            const m = parseGroup(body.d);
            console.log('[qq-hook] group parsed:', JSON.stringify({ openid: m.openid, groupOpenid: m.groupOpenid, text: m.text }));
            if (!m.groupOpenid) return ack;

            await this.s.put('lastUserAt', now());
            await this.s.put('qqReply', { msgId: m.id, eventId, at: now(), used: 0, groupOpenid: m.groupOpenid });

            const groups = (await this.s.get('qqGroups')) || {};
            if (await this._handleGroupCommand(acc, m, groups)) return ack;

            const names = (await this.s.get('qqNames')) || {};
            const who = memberLabel(m.openid, names);
            await this._enqueue([withSourceTag(m, `[QQ群聊·${who}]`)]);
            return ack;
        }

        return ack;
    }
}
