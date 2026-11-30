/**
 * The GitHub URL table both `prFromUrl` and the declarativeContent rule are
 * checked against (Review Focus RF3): only real PR pages match.
 */
export const PR_PAGES: [
	string,
	{ owner: string; repo: string; number: number },
][] = [
	[
		"https://github.com/acme/widget/pull/7",
		{ owner: "acme", repo: "widget", number: 7 },
	],
	// An Enterprise Managed User's handle has an underscore.
	[
		"https://github.com/alice_acme/widget/pull/8",
		{ owner: "alice_acme", repo: "widget", number: 8 },
	],
	// The largest number the pattern takes: 15 digits.
	[
		"https://github.com/acme/widget/pull/999999999999999",
		{ owner: "acme", repo: "widget", number: 999999999999999 },
	],
	[
		"https://github.com/acme/widget/pull/7/files#diff-1",
		{ owner: "acme", repo: "widget", number: 7 },
	],
	[
		"https://github.com/acme/widget/pull/12/files#diff-abc123",
		{ owner: "acme", repo: "widget", number: 12 },
	],
	[
		"https://github.com/acme/widget/pull/12/",
		{ owner: "acme", repo: "widget", number: 12 },
	],
	[
		"https://github.com/acme/widget/pull/12/commits/0a1b2c",
		{ owner: "acme", repo: "widget", number: 12 },
	],
	[
		"https://github.com/acme/widget/pull/12?w=1",
		{ owner: "acme", repo: "widget", number: 12 },
	],
	[
		"https://github.com/acme/widget/pull/12/files?w=1#r99",
		{ owner: "acme", repo: "widget", number: 12 },
	],
	[
		"https://github.com/Acme-Corp/Widget.js/pull/3",
		{ owner: "Acme-Corp", repo: "Widget.js", number: 3 },
	],
	[
		"https://GITHUB.com/acme/my_repo/pull/4",
		{ owner: "acme", repo: "my_repo", number: 4 },
	],
	[
		"https://github.com:443/acme/widget/pull/5",
		{ owner: "acme", repo: "widget", number: 5 },
	],
];

export const NOT_PR_PAGES: string[] = [
	"https://github.com/acme/widget",
	"https://github.com/acme/widget/pulls",
	"https://github.com/acme/widget/pulls?q=is%3Aopen",
	"https://github.com/acme/widget/pull/12abc",
	"https://github.com/acme/widget/pull/new/branch",
	"https://github.com/acme/widget/pull/",
	"https://github.com/acme/widget/pull/0",
	// 16 digits: past the pattern's cap (and near the safe integer limit).
	"https://github.com/acme/widget/pull/1000000000000000",
	"https://github.com/acme/widget/pull/99999999999999999999",
	"https://github.com/_acme/widget/pull/7",
	"https://github.com/acme/widget/issues/7",
	"https://github.com/acme/pull/7",
	"https://github.com/pulls",
	"https://gist.github.com/acme/widget/pull/7",
	"https://github.com.evil.com/acme/widget/pull/7",
	"https://evil.com/github.com/acme/widget/pull/7",
	"https://www.github.com/acme/widget/pull/7",
	"https://ghe.example.com/acme/widget/pull/7",
	"http://github.com/acme/widget/pull/7",
	"https://github.com:8443/acme/widget/pull/7",
	"chrome://extensions",
	"about:blank",
	"not a url",
	"",
];
