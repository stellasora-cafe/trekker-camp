/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { decimalCounter } from './util/decimal-counter.js';
import { PrimaryColumn, Check, Entity, Index, JoinColumn, Column, ManyToOne } from 'typeorm';
import { id } from './util/id.js';
import { MiUser } from './User.js';
import { MiDriveFile } from './DriveFile.js';
import { MiChatRoom } from './ChatRoom.js';

@Entity('chat_message')
@Index('idx_chat_message_conv_id_conv_seq', ['convId', 'convSeq'], { unique: true, where: "(\"encryptionVersion\" = 1)" })
@Index('idx_chat_message_conv_id_epoch_sender_device_id_sender_counter', ['convId', 'epoch', 'senderDeviceId', 'senderCounter'], { unique: true, where: "(\"encryptionVersion\" = 1)" })
@Index('idx_chat_message_conv_id_sender_device_id_client_msg_id', ['convId', 'senderDeviceId', 'clientMsgId'], { unique: true, where: "(\"encryptionVersion\" = 1)" })
@Check('ck_chat_message_encryption', `"encryptionVersion" = 0 OR ("encryptionVersion" = 1 AND num_nonnulls("toUserId", "toRoomId") = 1 AND "text" IS NULL AND "fileId" IS NULL AND "uri" IS NULL AND cardinality("reactions") = 0 AND "convId" IS NOT NULL AND "epoch" > 0 AND "epoch" IS NOT NULL AND "convSeq" > 0 AND "convSeq" IS NOT NULL AND "serverCreatedAt" IS NOT NULL AND "senderDeviceId" IS NOT NULL AND "clientMsgId" IS NOT NULL AND "senderCounter" IS NOT NULL AND "senderCounter" >= 0 AND "wireHash" IS NOT NULL AND "frankingTag" IS NOT NULL AND "stampBody" IS NOT NULL AND "serverStamp" IS NOT NULL AND "kind" IS NOT NULL AND (("kind" = 'message' AND "targetId" IS NULL) OR ("kind" IN ('delete', 'react', 'unreact') AND "targetId" IS NOT NULL)))`)
export class MiChatMessage {
	@PrimaryColumn(id())
	public id: string;

	@Index()
	@Column({
		...id(),
	})
	public fromUserId: MiUser['id'];

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public fromUser: MiUser | null;

	@Index()
	@Column({
		...id(), nullable: true,
	})
	public toUserId: MiUser['id'] | null;

	@ManyToOne(() => MiUser, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public toUser: MiUser | null;

	@Index()
	@Column({
		...id(), nullable: true,
	})
	public toRoomId: MiChatRoom['id'] | null;

	@ManyToOne(() => MiChatRoom, {
		onDelete: 'CASCADE',
	})
	@JoinColumn()
	public toRoom: MiChatRoom | null;

	@Column('varchar', {
		length: 4096, nullable: true,
	})
	public text: string | null;

	@Column('varchar', {
		length: 512, nullable: true,
	})
	public uri: string | null;

	@Column({
		...id(),
		array: true, default: '{}',
	})
	public reads: MiUser['id'][];

	@Column({
		...id(),
		nullable: true,
	})
	public fileId: MiDriveFile['id'] | null;

	@ManyToOne(() => MiDriveFile, {
		onDelete: 'SET NULL',
	})
	@JoinColumn()
	public file: MiDriveFile | null;

	@Column('varchar', {
		length: 1024, array: true, default: '{}',
	})
	public reactions: string[];

	@Column('smallint', { default: 0 })
	public encryptionVersion: number;

	@Column('text', { nullable: true })
	public convId: string | null;

	@Column('integer', { nullable: true })
	public epoch: number | null;

	@Column('bigint', { transformer: decimalCounter, nullable: true })
	public convSeq: string | null;

	@Column('bigint', { transformer: decimalCounter, nullable: true })
	public serverCreatedAt: string | null;

	@Column('text', { nullable: true })
	public senderDeviceId: string | null;

	@Column('text', { nullable: true })
	public delegationId: string | null;

	@Column('text', { nullable: true })
	public clientMsgId: string | null;

	@Column('bigint', { transformer: decimalCounter, nullable: true })
	public senderCounter: string | null;

	@Column('text', { nullable: true })
	public wire: string | null;

	@Column('text', { nullable: true })
	public wireHash: string | null;

	@Column('text', { nullable: true })
	public frankingTag: string | null;

	@Column('text', { nullable: true })
	public stampBody: string | null;

	@Column('text', { nullable: true })
	public serverStamp: string | null;

	@Column('text', { nullable: true })
	public kind: string | null;

	@Column('text', { nullable: true })
	public targetId: string | null;

	@Column('text', { nullable: true })
	public reactionOpRef: string | null;
}
