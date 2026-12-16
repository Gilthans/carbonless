import { writeScenario } from "../test/fake-gh/scenario";
import {
	createMethodologyRepo,
	METHODOLOGIES,
	type Stage,
} from "../test/methodology-fixture";
import { fileSection, openFiles } from "./files-ui";
import { expect, OWNER_REPO, PR_NUMBER, test } from "./fixtures";

// Its own crb serve: stages restart it, so the next open reads GitHub afresh.
test.use({ crbServer: "own" });

/**
 * The git-methodology matrix end to end (docs/git-methodology.md): the
 * updated PR shows only its own files whatever the history shape, and once
 * landed still does, under the Merged banner exactly when GitHub says merged.
 */
for (const m of METHODOLOGIES) {
	test(`git methodology ${m.name}: only the PR's own files; merged per GitHub`, async ({
		page,
		startCrb,
		workdir,
	}) => {
		const repo = createMethodologyRepo(m, PR_NUMBER);
		try {
			const stage = (s: Stage) => {
				repo.setStage(s);
				writeScenario(workdir, {
					repoPath: repo.path,
					user: { login: "Octo_Cat" },
					nameWithOwner: OWNER_REPO,
					prs: { [PR_NUMBER]: repo.prEntry(s) },
				});
			};
			const expectPrFiles = async (url: string) => {
				await openFiles(page, url);
				for (const path of repo.prPaths) {
					await expect(fileSection(page, path)).toBeVisible();
				}
				for (const path of ["base-x.txt", "base-y.txt"]) {
					await expect(fileSection(page, path)).toHaveCount(0);
				}
			};

			stage("updated");
			const crb = await startCrb();
			await expectPrFiles(crb.url);
			// Leave first: its page would poll the stopped server.
			await page.goto("about:blank");
			await crb.stop();

			stage("landed");
			// Merged or not, it opens on the PR's own files (CAR-527), under the
			// Merged banner exactly when GitHub says merged.
			const again = await startCrb();
			await expectPrFiles(again.url);
			const banner = page
				.getByTestId("pr-ended-banner")
				.filter({ visible: true });
			if (m.landing === "open") {
				await expect(banner).toHaveCount(0);
			} else {
				await expect(banner).toHaveAttribute("data-state", "MERGED");
			}
			await page.goto("about:blank");
			await again.stop();
		} finally {
			repo.cleanup();
		}
	});
}
