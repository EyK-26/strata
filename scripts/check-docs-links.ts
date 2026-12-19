#!/usr/bin/env bun
/**
 * Check the links in the repository's Markdown: relative links and same-page anchors, and
 * absolute links to this repository's main branch, must resolve to files and headings that
 * exist. Starter templates are skipped; their links resolve inside a generated application.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, sep } from 'node:path';

import { gitEnvironment } from './git-environment';

const ROOT = join(import.meta.dir, '..');

const REPOSITORY_URL =
	/^https:\/\/github\.com\/EyK-26\/strata\/(?:blob|tree)\/main\/([^#?]*)(?:\?[^#]*)?(?:#(.*))?$/;

const SKIPPED = [/^packages\/strata-starter\/templates\//, /(?:^|\/)node_modules\//];

/** The GitHub anchor for a heading: lowercase, punctuation removed, spaces become hyphens. */
function headingSlug(heading: string): string {
	return heading
		.replace(/`([^`]*)`/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, '')
		.replace(/\s/g, '-');
}

/** Markdown without fenced code blocks, whose examples are not headings or links. */
function withoutFences(markdown: string): string {
	return markdown.replace(/^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\2[ \t]*$/gm, '');
}

/** Markdown with fenced code blocks and inline code removed, so examples are not checked. */
function proseOf(markdown: string): string {
	return withoutFences(markdown).replace(/`[^`\n]*`/g, '');
}

/** Every anchor a Markdown file defines, with GitHub's -1, -2 suffixes for repeated headings. */
function anchorsOf(markdown: string): Set<string> {
	const anchors = new Set<string>();

	const seen = new Map<string, number>();

	for (const [, heading] of withoutFences(markdown).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
		const slug = headingSlug(heading ?? '');

		const count = seen.get(slug) ?? 0;

		anchors.add(count === 0 ? slug : `${slug}-${count}`);
		seen.set(slug, count + 1);
	}

	for (const [, name] of markdown.matchAll(/<a\s+(?:name|id)="([^"]+)"/g)) {
		anchors.add(name ?? '');
	}

	return anchors;
}

/** Link targets in prose: inline links, images and reference definitions. */
function linkTargets(markdown: string): string[] {
	const prose = proseOf(markdown);

	const targets = [...prose.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map(
		([, target]) => target ?? '',
	);

	for (const [, target] of prose.matchAll(
		/^\s{0,3}\[[^\]]+\]:\s+<?(\S+?)>?(?:\s+"[^"]*")?\s*$/gm,
	)) {
		targets.push(target ?? '');
	}

	return targets;
}

/** Problems with one Markdown file's links; `file` is relative to `root`. */
function brokenLinks(root: string, file: string, markdown: string): string[] {
	const problems: string[] = [];

	const anchorCache = new Map<string, Set<string>>();

	const anchorsFor = (path: string): Set<string> => {
		const cached = anchorCache.get(path);

		if (cached) {
			return cached;
		}

		const anchors = anchorsOf(readFileSync(join(root, path), 'utf8'));

		anchorCache.set(path, anchors);

		return anchors;
	};

	for (const target of linkTargets(markdown)) {
		let path: string;

		let anchor: string | undefined;

		const repository = REPOSITORY_URL.exec(target);

		if (repository) {
			path = normalize(decodeURIComponent(repository[1] ?? '')).replace(/\/$/, '') || '.';
			anchor = repository[2];
		} else if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) {
			continue;
		} else {
			const [location = '', fragment] = target.split('#', 2);

			if (location === '') {
				if (fragment && !anchorsOf(markdown).has(decodeURIComponent(fragment).toLowerCase())) {
					problems.push(`${file}: ${target} names a heading that this page does not have`);
				}

				continue;
			}

			anchor = fragment;
			path = normalize(join(dirname(file), decodeURIComponent(location.split('?', 1)[0] ?? '')));
		}

		if (path === '..' || path.startsWith(`..${sep}`)) {
			problems.push(`${file}: ${target} points outside the repository`);
			continue;
		}

		if (!existsSync(join(root, path))) {
			problems.push(`${file}: ${target} does not exist`);
			continue;
		}

		if (
			anchor &&
			path.endsWith('.md') &&
			statSync(join(root, path)).isFile() &&
			!anchorsFor(path).has(decodeURIComponent(anchor).toLowerCase())
		) {
			problems.push(`${file}: ${target} names a heading that ${path} does not have`);
		}
	}

	return problems;
}

/** Tracked Markdown files that the check covers, relative to `root`. */
function markdownFiles(root: string): string[] {
	const listed = Bun.spawnSync(['git', 'ls-files', '-z', '--', '*.md'], {
		cwd: root,
		env: gitEnvironment(process.env),
	});

	if (!listed.success) {
		throw new Error(`git ls-files failed: ${listed.stderr.toString().trim()}`);
	}

	return listed.stdout
		.toString()
		.split('\0')
		.filter((path) => path !== '' && !SKIPPED.some((pattern) => pattern.test(path)))
		.filter((path) => existsSync(join(root, path)))
		.sort();
}

function checkDocsLinks(root: string = ROOT): string[] {
	return markdownFiles(root).flatMap((file) =>
		brokenLinks(root, file, readFileSync(join(root, file), 'utf8')),
	);
}

if (import.meta.main) {
	const problems = checkDocsLinks();

	if (problems.length > 0) {
		console.error(`Broken documentation links:\n${problems.map((line) => `- ${line}`).join('\n')}`);
		process.exit(1);
	}

	console.log(`Documentation links resolve in ${markdownFiles(ROOT).length} Markdown files.`);
}

export { anchorsOf, brokenLinks, checkDocsLinks, headingSlug, linkTargets };
