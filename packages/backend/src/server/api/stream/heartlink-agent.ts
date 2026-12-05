/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import type { EventEmitter } from 'node:events';
import { WebSocket } from 'ws';
import type { MiAccessToken } from '@/models/AccessToken.js';
import type { HeartlinkAgentService } from '@/core/heartlink/HeartlinkAgentService.js';

export async function listenAgent(ws: WebSocket, bus: EventEmitter, agents: HeartlinkAgentService, token: MiAccessToken, convId: string, peer: string, expiresAt: number) {
	let subscription: string | null = null;
	const send = (type: string, body: unknown) => {
		if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, body }));
	};
	const close = () => ws.close(4001, 'Device authorization ended');
	const timeout = setTimeout(close, Math.max(0, expiresAt - Date.now()));
	const scopeDenied = () => send('error', { code: 'SCOPE_DENIED' });
	const recheck = async () => {
		try { await agents.streamAccess(token, convId); } catch { close(); }
	};
	const onEvent = async (data: { channel: string; message: { type: string; body: any } }) => {
		if (data.channel === 'mainStream:' + token.userId && ['heartlinkDelegationRevoked', 'heartlinkSecurityChanged'].includes(data.message.type)) {
			await recheck(); return;
		}
		const id = subscription;
		if (!id || data.channel !== 'chatUserStream:' + token.userId + '-' + peer || data.message.type !== 'message') return;
		const msg = data.message.body;
		if (msg?.encryptionVersion !== 1 || msg.convId !== convId || typeof msg.id !== 'string') return;
		try {
			if (await agents.streamAccess(token, convId, msg.id) && id === subscription) send('channel', { id, type: 'message', body: msg });
		} catch { close(); }
	};
	bus.on('message', onEvent);
	ws.once('close', () => { clearTimeout(timeout); bus.off('message', onEvent); });
	ws.on('message', async raw => {
		try {
			const { type, body } = JSON.parse(raw.toString());
			await agents.streamAccess(token, convId);
			if (type === 'ping') send('pong', {});
			else if (type === 'disconnect' && body?.id === subscription) subscription = null;
			else if (type === 'connect' && body?.channel === 'chatUser' && body.params?.otherId === peer && typeof body.id === 'string') {
				subscription = body.id;
				if (body.pong) send('connected', { id: subscription });
			} else scopeDenied();
		} catch { close(); }
	});
	await recheck();
}
