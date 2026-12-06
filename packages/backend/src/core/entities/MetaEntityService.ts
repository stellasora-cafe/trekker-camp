/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Brackets } from 'typeorm';
import { Inject, Injectable } from '@nestjs/common';
import JSON5 from 'json5';
import type { Packed } from '@/misc/json-schema.js';
import type { MiMeta } from '@/models/Meta.js';
import type { AdsRepository } from '@/models/_.js';
import { MAX_NOTE_TEXT_LENGTH } from '@/const.js';
import { bindThis } from '@/decorators.js';
import { SystemAccountService } from '@/core/SystemAccountService.js';
import type { Config } from '@/config.js';
import { DI } from '@/di-symbols.js';
import { DEFAULT_POLICIES } from '@/core/RoleService.js';
import { MemorySingleCache } from '@/misc/cache.js';
import type { MiAd } from '@/models/Ad.js';

@Injectable()
export class MetaEntityService {
	private adsCache = new MemorySingleCache<MiAd[]>(15_000);
	private cachedLightTheme: { raw: string; parsed: string | null } | null = null;
	private cachedDarkTheme: { raw: string; parsed: string | null } | null = null;
	constructor(
		@Inject(DI.config)
		private config: Config,

		@Inject(DI.meta)
		private meta: MiMeta,

		@Inject(DI.adsRepository)
		private adsRepository: AdsRepository,

		private systemAccountService: SystemAccountService,
	) { }

	@bindThis
	public async pack(meta?: MiMeta): Promise<Packed<'MetaLite'>> {
		let instance = meta;

		if (!instance) {
			instance = this.meta;
		}

		const fetchAds = () => {
			const now = new Date();
			return this.adsRepository.createQueryBuilder('ads')
				.where('ads.expiresAt > :now', { now })
				.andWhere('ads.startsAt <= :now', { now })
				.andWhere(new Brackets(qb => {
					// 曜日のビットフラグを確認する
					qb.where('ads.dayOfWeek & :dayOfWeek > 0', { dayOfWeek: 1 << now.getDay() })
						.orWhere('ads.dayOfWeek = 0');
				}))
				.getMany();
		};
		const ads = process.env.NODE_ENV === 'test'
			? await fetchAds()
			: await this.adsCache.fetch(fetchAds);

		// クライアントの手間を減らすためあらかじめJSONに変換しておく（生文字列が変わらない限り再パースしない）
		let defaultLightTheme: string | null = null;
		let defaultDarkTheme: string | null = null;
		if (instance.defaultLightTheme) {
			if (this.cachedLightTheme?.raw === instance.defaultLightTheme) {
				defaultLightTheme = this.cachedLightTheme.parsed;
			} else {
				try {
					defaultLightTheme = JSON.stringify(JSON5.parse(instance.defaultLightTheme));
				} catch (_) {
					defaultLightTheme = null;
				}
				this.cachedLightTheme = { raw: instance.defaultLightTheme, parsed: defaultLightTheme };
			}
		}
		if (instance.defaultDarkTheme) {
			if (this.cachedDarkTheme?.raw === instance.defaultDarkTheme) {
				defaultDarkTheme = this.cachedDarkTheme.parsed;
			} else {
				try {
					defaultDarkTheme = JSON.stringify(JSON5.parse(instance.defaultDarkTheme));
				} catch (_) {
					defaultDarkTheme = null;
				}
				this.cachedDarkTheme = { raw: instance.defaultDarkTheme, parsed: defaultDarkTheme };
			}
		}

		const packed: Packed<'MetaLite'> = {
			maintainerName: instance.maintainerName,
			maintainerEmail: instance.maintainerEmail,

			version: this.config.version,
			providesTarball: this.config.publishTarballInsteadOfProvideRepositoryUrl,

			name: instance.name,
			shortName: instance.shortName,
			uri: this.config.url,
			description: instance.description,
			langs: instance.langs,
			tosUrl: instance.termsOfServiceUrl,
			repositoryUrl: instance.repositoryUrl,
			feedbackUrl: instance.feedbackUrl,
			impressumUrl: instance.impressumUrl,
			privacyPolicyUrl: instance.privacyPolicyUrl,
			inquiryUrl: instance.inquiryUrl,
			disableRegistration: instance.disableRegistration,
			emailRequiredForSignup: !instance.enablePhoneVerification,
			enablePhoneVerification: instance.enablePhoneVerification,
			allowEmailSignup: instance.allowEmailSignup,
			restrictSignupEmailDomains: instance.restrictSignupEmailDomains,
			requireNumericQqEmail: instance.requireNumericQqEmail,
			phoneVerificationAvailable: Boolean(instance.enablePhoneVerification && instance.verificationSettings?.accessKeyId && instance.verificationSettings.accessKeySecret && instance.verificationSettings.signName && (instance.verificationSettings.templateCode ?? '100001')),
			enableHcaptcha: instance.enableHcaptcha,
			hcaptchaSiteKey: instance.hcaptchaSiteKey,
			enableMcaptcha: instance.enableMcaptcha,
			mcaptchaSiteKey: instance.mcaptchaSitekey,
			mcaptchaInstanceUrl: instance.mcaptchaInstanceUrl,
			enableRecaptcha: instance.enableRecaptcha,
			recaptchaSiteKey: instance.recaptchaSiteKey,
			enableTurnstile: instance.enableTurnstile,
			turnstileSiteKey: instance.turnstileSiteKey,
			enableTestcaptcha: instance.enableTestcaptcha,
			enableCap: instance.enableCap,
			googleAnalyticsMeasurementId: instance.googleAnalyticsMeasurementId,
			swPublickey: instance.swPublicKey,
			themeColor: instance.themeColor,
			mascotImageUrl: instance.mascotImageUrl ?? '/assets/ai.png',
			bannerUrl: instance.bannerUrl,
			infoImageUrl: instance.infoImageUrl,
			serverErrorImageUrl: instance.serverErrorImageUrl,
			notFoundImageUrl: instance.notFoundImageUrl,
			iconUrl: instance.iconUrl,
			backgroundImageUrl: instance.backgroundImageUrl,
			logoImageUrl: instance.logoImageUrl,
			maxNoteTextLength: MAX_NOTE_TEXT_LENGTH,
			defaultLightTheme,
			defaultDarkTheme,
			clientOptions: instance.clientOptions,
			ads: ads.map(ad => ({
				id: ad.id,
				url: ad.url,
				place: ad.place,
				ratio: ad.ratio,
				imageUrl: ad.imageUrl,
				dayOfWeek: ad.dayOfWeek,
				isSensitive: ad.isSensitive ? true : undefined,
			})),
			notesPerOneAd: instance.notesPerOneAd,
			enableEmail: instance.enableEmail,
			enableServiceWorker: instance.enableServiceWorker,

			translatorAvailable: instance.deeplAuthKey != null,

			serverRules: instance.serverRules,

			policies: { ...DEFAULT_POLICIES, ...instance.policies, gtlAvailable: false },

			sentryForFrontend: this.config.sentryForFrontend ?? null,
			mediaProxy: this.config.mediaProxy,
			enableUrlPreview: instance.urlPreviewEnabled,
			noteSearchableScope: (this.config.fulltextSearch?.provider === 'meilisearch' && this.config.meilisearch?.scope === 'local') ? 'local' : 'global',
			maxFileSize: this.config.maxFileSize,
			federation: this.meta.federation,
		};

		return packed;
	}

	@bindThis
	public async packDetailed(meta?: MiMeta): Promise<Packed<'MetaDetailed'>> {
		let instance = meta;

		if (!instance) {
			instance = this.meta;
		}

		const packed = await this.pack(instance);

		const proxyAccount = await this.systemAccountService.fetch('proxy');

		const packDetailed: Packed<'MetaDetailed'> = {
			...packed,
			cacheRemoteFiles: instance.cacheRemoteFiles,
			cacheRemoteSensitiveFiles: instance.cacheRemoteSensitiveFiles,
			requireSetup: this.meta.rootUserId == null,
			proxyAccountName: proxyAccount.username,
			features: {
				localTimeline: instance.policies.ltlAvailable,
				globalTimeline: false,
				registration: !instance.disableRegistration,
				emailRequiredForSignup: !instance.enablePhoneVerification,
				hcaptcha: instance.enableHcaptcha,
				recaptcha: instance.enableRecaptcha,
				turnstile: instance.enableTurnstile,
				objectStorage: instance.useObjectStorage,
				serviceWorker: instance.enableServiceWorker,
				miauth: true,
			},
		};

		return packDetailed;
	}
}

