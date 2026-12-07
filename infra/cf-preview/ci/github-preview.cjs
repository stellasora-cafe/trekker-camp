/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

const MARKER = '<!-- trekker-camp-cf-preview -->';

function previewOrigin(name, subdomain) {
	subdomain ||= 'hepudding';
	if (!/^pr[1-9]\d*$/.test(name) || !/^[a-z0-9-]+$/.test(subdomain)) {
		throw new Error('Invalid Preview name or CLOUDFLARE_WORKERS_SUBDOMAIN.');
	}
	return `https://${name}-trekker-camp-preview.${subdomain}.workers.dev`;
}

function previewTarget(value, subdomain = process.env.CLOUDFLARE_WORKERS_SUBDOMAIN) {
	const number = Number(value);
	if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(number)) {
		throw new Error('pr_number must be a positive integer.');
	}
	const name = `pr${number}`;
	return { number, name, url: previewOrigin(name, subdomain), environment: `preview/pr-${number}` };
}

module.exports = function previewGitHub({ github, context, core, env = process.env }) {
	const target = previewTarget(env.PR_NUMBER, env.CLOUDFLARE_WORKERS_SUBDOMAIN);
	const source = context.payload.pull_request;
	const repo = context.repo;
	const { issues, pulls, repos } = github.rest;
	const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
	const commit = env.HEAD_SHA;

	async function comment(status) {
		const body = [
			MARKER,
			'### 旅人营地 PR 预览',
			'',
			'| 项目 | 详情 |',
			'| --- | --- |',
			`| 状态 | **${status}** · [工作流](${runUrl}) |`,
			`| 预览 | ${target.url} |`,
			'| 登录 | GitHub OAuth · `stellasora-cafe` 有效组织成员或 `stellasora-cafe/trekker-camp` 仓库维护者 |',
			`| 提交 | \`${commit}\` |`,
			'| 运行环境 | CF Containers standard-2 · 临时 PostgreSQL / Redis · 空闲 15 分钟后休眠 |',
			`| 更新 | ${new Date().toISOString()} |`,
		].join('\n');
		const params = { ...repo, issue_number: target.number };
		for await (const { data } of github.paginate.iterator(issues.listComments, { ...params, per_page: 100 })) {
			const existing = data.find(item => item.user?.login === 'github-actions[bot]' && item.body?.startsWith(MARKER));
			if (existing) {
				await issues.updateComment({ ...repo, comment_id: existing.id, body });
				return;
			}
		}
		await issues.createComment({ ...params, body });
	}

	function status(deploymentId, state, description, environmentUrl) {
		return repos.createDeploymentStatus({
			...repo,
			deployment_id: deploymentId,
			state,
			description,
			log_url: runUrl,
			environment: target.environment,
			environment_url: environmentUrl,
			auto_inactive: false,
		});
	}

	async function deactivate(exceptId) {
		for await (const { data } of github.paginate.iterator(repos.listDeployments, {
			...repo, environment: target.environment, per_page: 100,
		})) {
			for (const deployment of data) {
				if (deployment.id === exceptId) continue;
				const { data: [latest] } = await repos.listDeploymentStatuses({
					...repo, deployment_id: deployment.id, per_page: 1,
				});
				if (latest?.state !== 'inactive') {
					await status(deployment.id, 'inactive', 'Preview is no longer active');
				}
			}
		}
	}

	return {
		async resolve(operation) {
			const { data: pr } = await pulls.get({ ...repo, pull_number: target.number });
			if (pr.head.repo?.full_name !== `${repo.owner}/${repo.repo}`) {
				// A deleted same-repo head branch can also remove the head repo from the API response.
				if (operation !== 'delete' || source?.head.repo?.full_name !== `${repo.owner}/${repo.repo}`) {
					throw new Error('This preview workflow requires a same-repository pull request.');
				}
			}
			if (operation === 'deploy' && (pr.state !== 'open'
				|| (commit || source?.head.sha || pr.head.sha) !== pr.head.sha)) {
				core.notice('The pull request is closed or a newer commit is available.');
				return;
			}
			if (operation === 'delete' && source && pr.state !== 'closed') {
				core.notice('The pull request reopened before cleanup started.');
				return;
			}
			core.setOutput('run', 'true');
			core.setOutput('head_sha', pr.head.sha);
			core.setOutput('preview_name', target.name);
			core.setOutput('preview_url', target.url);
		},

		async begin() {
			const { data } = await repos.createDeployment({
				...repo,
				ref: commit,
				environment: target.environment,
				description: 'Trekker Camp Cloudflare preview',
				transient_environment: true,
				production_environment: false,
				auto_merge: false,
				required_contexts: [],
			});
			core.setOutput('deployment_id', data.id);
			await Promise.all([status(data.id, 'in_progress', 'Building preview'), comment('Building...')]);
		},

		async finish() {
			const deploymentId = Number(env.DEPLOYMENT_ID);
			switch (env.RESULT) {
				case 'success':
					await status(deploymentId, 'success', 'Preview is ready', target.url);
					await Promise.all([deactivate(deploymentId), comment('Ready')]);
					break;
				case 'cancelled':
					await Promise.all([status(deploymentId, 'inactive', 'Preview build cancelled'), comment('Cancelled')]);
					break;
				default:
					await Promise.all([status(deploymentId, 'failure', 'Preview deployment failed'), comment('Failed')]);
			}
		},

		async cleanup() {
			if (env.RESULT !== 'success') {
				await comment('Cleanup failed');
				return;
			}
			await deactivate();
			await comment(source ? 'Cleaned up · 已随 PR 关闭回收' : 'Cleaned up · 已手动回收');
		},
	};
};

module.exports.previewTarget = previewTarget;
module.exports.previewOrigin = previewOrigin;
