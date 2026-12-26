import { App, Modal, Notice } from "obsidian";
import type { S3Client } from "@aws-sdk/client-s3";
import type { S3SyncSettings } from "./settings";
import type { SyncManifest } from "./manifest";
import type { SyncAction, SyncPlan, SyncPlanEntry, HashCache } from "./plan";
import type { SyncResult } from "./sync";
import { computeSyncPlan } from "./plan";
import { runSync, SyncCancelledError } from "./sync";
import { describeError } from "./s3";
import { copyText } from "./clipboard";
import type { BackgroundSync, BackgroundSnapshot } from "./background";

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const ACTION_LABEL: Record<SyncAction, string> = {
	"download-new":    "new file",
	"download-update": "modified",
	"upload-new":      "new file",
	"upload-update":   "modified",
	"delete-local":    "deleted",
	"delete-remote":   "deleted",
	"conflict":        "conflict",
};

interface Section {
	heading: string;
	hint: string;
	actions: SyncAction[];
}

const SECTIONS: Section[] = [
	{
		heading: "Changes to pull from S3",
		hint: "(will be downloaded)",
		actions: ["download-new", "download-update"],
	},
	{
		heading: "Changes to push to S3",
		hint: "(will be uploaded)",
		actions: ["upload-new", "upload-update"],
	},
	{
		heading: "Deletions to apply locally",
		hint: "(removed on another device)",
		actions: ["delete-local"],
	},
	{
		heading: "Deletions to apply to S3",
		hint: "(removed on this device)",
		actions: ["delete-remote"],
	},
	{
		heading: "Conflicts",
		hint: "(both sides changed — a copy will be created)",
		actions: ["conflict"],
	},
];

// ---------------------------------------------------------------------------
// Step definitions
// ---------------------------------------------------------------------------

interface StepDef {
	label: string;
}

const STEPS: StepDef[] = [
	{ label: "Checking for changes" },
	{ label: "Preview changes" },
	{ label: "Acquiring lock" },
	{ label: "Pulling changes" },
	{ label: "Pushing changes" },
	{ label: "Finalizing" },
];

type ModalState = "planning" | "confirming" | "syncing" | "done" | "error" | "cancelled";

// ---------------------------------------------------------------------------
// SyncProgressModal
// ---------------------------------------------------------------------------

export class SyncProgressModal extends Modal {
	private client: S3Client;
	private settings: S3SyncSettings;
	private cachedManifest: SyncManifest;
	private saveCachedData: (data: { manifest: SyncManifest }) => Promise<void>;
	private onComplete: (result: SyncResult | null) => void;

	private state: ModalState = "planning";
	private currentStep = 0; // 0-based index into STEPS
	private stepDetail = "";
	private plan: SyncPlan | null = null;
	private hashCache: HashCache | null = null;
	private result: SyncResult | null = null;
	private errorMessage = "";
	private errorAdvice: string[] = [];
	/** The whole story, for the clipboard. */
	private errorFullText = "";
	private _finished = false;

	private abortController: AbortController | null = null;

	// Set when the modal watches an auto-sync already in flight instead of
	// running its own plan → confirm → sync cycle.
	private background: BackgroundSync | null;
	private unsubscribe: (() => void) | null = null;

	// DOM references for efficient updates
	private stepEls: HTMLElement[] = [];
	private detailEl: HTMLElement | null = null;
	private planContentEl: HTMLElement | null = null;
	private buttonRow: HTMLElement | null = null;

	constructor(
		app: App,
		client: S3Client,
		settings: S3SyncSettings,
		cachedManifest: SyncManifest,
		saveCachedData: (data: { manifest: SyncManifest }) => Promise<void>,
		onComplete: (result: SyncResult | null) => void,
		background?: BackgroundSync
	) {
		super(app);
		this.background = background ?? null;
		this.client = client;
		this.settings = settings;
		this.cachedManifest = cachedManifest;
		this.saveCachedData = saveCachedData;
		this.onComplete = onComplete;
	}

	/** The auto-sync this modal is watching, if any. */
	get watching(): BackgroundSync | null {
		return this.background;
	}

	// Called by plugin when user re-triggers sync while this modal is active.
	bringToFront() {
		this.modalEl.focus();
	}

	// Override Modal.close() to:
	// - Block accidental close (outside click, X button) during planning/syncing
	// - Ensure onComplete is always called exactly once on legitimate close
	close() {
		if (this.state === "planning" || this.state === "syncing") {
			// Must use the Cancel button; outside click and X are ignored
			return;
		}
		this.finish();
		super.close();
	}

	onClose() {
		// Closing an attached modal only stops watching; the auto-sync goes on
		// unless the user pressed Cancel.
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.abortController?.abort();
		this.contentEl.empty();
	}

	// Calls onComplete exactly once regardless of close path
	private finish() {
		if (this._finished) return;
		this._finished = true;
		this.onComplete(this.state === "done" ? this.result : null);
	}

	async onOpen() {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("s3-sync-progress-modal");

		// Remove Obsidian's built-in X close button — we control closing
		this.modalEl.querySelector(".modal-close-button")?.remove();

		contentEl.createEl("h2", { text: "S3 Sync" });

		// Step list
		const stepList = contentEl.createDiv({ cls: "s3-step-list" });
		for (let i = 0; i < STEPS.length; i++) {
			const el = stepList.createDiv({ cls: "s3-step" });
			const icon = el.createSpan({ cls: "s3-step-icon" });
			icon.setText("○");
			el.createSpan({ text: STEPS[i].label, cls: "s3-step-label" });
			this.stepEls.push(el);
		}

		// Detail line (sub-progress)
		this.detailEl = contentEl.createDiv({ cls: "s3-step-detail" });

		// Plan content area (shown during confirming)
		this.planContentEl = contentEl.createDiv({ cls: "s3-plan-content" });

		// Button row
		this.buttonRow = contentEl.createDiv({ cls: "s3-sync-button-row" });

		if (this.background) {
			const preview = this.stepEls[1]?.querySelector(".s3-step-label");
			preview?.setText(`${STEPS[1].label} (skipped: auto-sync)`);
			this.unsubscribe = this.background.subscribe((s) => this.applySnapshot(s));
			return;
		}

		this.render();
		await this.startPlanning();
	}

	private applySnapshot(s: BackgroundSnapshot) {
		this.state = s.phase;
		this.currentStep = s.stepIndex;
		this.stepDetail = s.detail;
		this.result = s.result;
		this.errorMessage = s.errorMessage;
		this.errorAdvice = s.errorAdvice ?? [];
		this.errorFullText = s.errorFullText ?? s.errorMessage;
		this.render();
	}

	// Hide: stop watching, let the auto-sync finish on its own (it reports
	// via a notice once nobody is watching).
	private detach() {
		this.finish();
		super.close();
	}

	// -----------------------------------------------------------------------
	// State machine
	// -----------------------------------------------------------------------

	private async startPlanning() {
		this.state = "planning";
		this.currentStep = 0;
		// A previous run's fix list must not linger behind the new one.
		this.errorMessage = "";
		this.errorAdvice = [];
		this.render();
		this.abortController = new AbortController();

		try {
			this.plan = await computeSyncPlan(
				this.app,
				this.client,
				this.settings,
				this.cachedManifest,
				(detail) => {
					this.stepDetail = detail;
					this.renderDetail();
				},
				this.abortController.signal
			);
			this.hashCache = this.plan.hashCache;
			this.stepDetail = "";
			this.state = "confirming";
			this.currentStep = 1;
			this.render();
		} catch (e: any) {
			this.state = e instanceof SyncCancelledError ? "cancelled" : "error";
			this.setError(e);
			this.render();
		}
	}

	private async startSync() {
		this.state = "syncing";
		this.currentStep = 2;
		this.render();

		this.abortController = new AbortController();

		try {
			this.result = await runSync(
				this.app,
				this.client,
				this.settings,
				{ manifest: this.cachedManifest },
				this.saveCachedData,
				(step, detail, result) => {
					this.currentStep = step - 1; // step 3–6 → index 2–5
					this.stepDetail = detail;
					this.result = result;
					this.render();
				},
				this.abortController.signal,
				this.hashCache ?? undefined,
				this.plan?.remoteManifest
			);

			this.state = "done";
			this.currentStep = STEPS.length; // all done
			this.stepDetail = "";
			this.render();
		} catch (e: any) {
			if (e instanceof SyncCancelledError) {
				this.state = "cancelled";
			} else {
				this.state = "error";
				this.setError(e);
			}
			this.render();
		}
	}

	/**
	 * Stores what went wrong. A TLS trust failure carries advice lines that
	 * deserve their own paragraphs — the fix list is the whole point of the
	 * error, and a single run-on line in a 12px detail row would hide it.
	 */
	private setError(e: unknown) {
		const report = describeError(e);
		this.errorMessage = report.message;
		this.errorAdvice = report.advice;
		this.errorFullText = report.fullText;
	}

	// -----------------------------------------------------------------------
	// Rendering
	// -----------------------------------------------------------------------

	private render() {
		this.renderSteps();
		this.renderDetail();
		this.renderPlanContent();
		this.renderButtons();
	}

	private renderSteps() {
		for (let i = 0; i < STEPS.length; i++) {
			const el = this.stepEls[i];
			if (!el) continue;

			const icon = el.querySelector(".s3-step-icon") as HTMLElement;

			el.removeClass("s3-step-done", "s3-step-active", "s3-step-pending");

			if (this.background && i === 1) {
				el.addClass("s3-step-pending");
				icon.setText("–");
			} else if (i < this.currentStep) {
				el.addClass("s3-step-done");
				icon.setText("✓");
			} else if (i === this.currentStep && this.state !== "done") {
				el.addClass("s3-step-active");
				icon.setText("◌");
			} else {
				el.addClass("s3-step-pending");
				icon.setText("○");
			}
		}

		// On error/cancelled, mark current step differently
		if (this.state === "error" || this.state === "cancelled") {
			const el = this.stepEls[this.currentStep];
			if (el) {
				const icon = el.querySelector(".s3-step-icon") as HTMLElement;
				el.removeClass("s3-step-active");
				el.addClass(this.state === "error" ? "s3-step-error" : "s3-step-cancelled");
				icon.setText(this.state === "error" ? "✗" : "—");
			}
		}
	}

	private renderDetail() {
		if (!this.detailEl) return;
		this.detailEl.empty();

		if ((this.state === "planning" || this.state === "syncing") && this.stepDetail) {
			this.detailEl.setText(this.stepDetail);
			if (this.result) {
				const counts = this.formatCounts(this.result);
				if (counts) {
					this.detailEl.createEl("br");
					this.detailEl.createSpan({ text: counts, cls: "s3-step-counts" });
				}
			}
		} else if (this.state === "error") {
			this.detailEl.setText(this.errorMessage);
			this.detailEl.addClass("s3-step-detail-error");
			for (const line of this.errorAdvice) {
				this.detailEl.createEl("br");
				this.detailEl.createSpan({ text: line, cls: "s3-step-advice" });
			}
		} else if (this.state === "cancelled") {
			this.detailEl.setText("Sync was cancelled. Partial changes may have been applied.");
		} else if (this.state === "done" && this.result) {
			const counts = this.formatCounts(this.result);
			this.detailEl.setText(counts || "Everything is up to date.");
			this.detailEl.removeClass("s3-step-detail-error");
		} else {
			this.detailEl.removeClass("s3-step-detail-error");
		}
	}

	private renderPlanContent() {
		if (!this.planContentEl) return;
		this.planContentEl.empty();

		if (this.state !== "confirming" || !this.plan) return;

		if (this.plan.entries.length === 0) {
			this.planContentEl.createEl("p", {
				text: "Nothing to sync — everything is up to date.",
				cls: "s3-sync-uptodate",
			});
			return;
		}

		for (const section of SECTIONS) {
			const items = this.plan.entries.filter((e) =>
				section.actions.includes(e.action)
			);
			if (items.length === 0) continue;

			this.renderSection(this.planContentEl, section, items);
		}
	}

	private renderSection(
		container: HTMLElement,
		section: Section,
		items: SyncPlanEntry[]
	) {
		const wrap = container.createDiv({ cls: "s3-sync-section" });

		const header = wrap.createDiv({ cls: "s3-sync-section-header" });
		header.createSpan({ text: section.heading, cls: "s3-sync-section-title" });
		header.createSpan({ text: `  ${section.hint}`, cls: "s3-sync-section-hint" });

		const list = wrap.createEl("ul", { cls: "s3-sync-file-list" });
		for (const entry of items) {
			const li = list.createEl("li");
			li.createSpan({
				text: ACTION_LABEL[entry.action].padEnd(10),
				cls: `s3-sync-label s3-sync-label-${entry.action}`,
			});
			li.createSpan({ text: entry.path, cls: "s3-sync-path" });
		}
	}

	private renderButtons() {
		if (!this.buttonRow) return;
		this.buttonRow.empty();

		if (this.background && (this.state === "planning" || this.state === "syncing")) {
			const hideBtn = this.buttonRow.createEl("button", { text: "Hide" });
			hideBtn.addEventListener("click", () => this.detach());
			const cancelBtn = this.buttonRow.createEl("button", { text: "Cancel" });
			// The background run's terminal snapshot moves the modal to "cancelled"
			cancelBtn.addEventListener("click", () => this.background?.abort());

		} else if (this.state === "confirming" && this.plan) {
			const hasChanges = this.plan.entries.length > 0;

			if (hasChanges) {
				const syncBtn = this.buttonRow.createEl("button", {
					text: "Sync",
					cls: "mod-cta",
				});
				syncBtn.addEventListener("click", () => this.startSync());
			}

			const cancelBtn = this.buttonRow.createEl("button", {
				text: hasChanges ? "Cancel" : "Close",
			});
			// close() is not blocked in confirming state — finish() handles onComplete
			cancelBtn.addEventListener("click", () => this.close());

		} else if (this.state === "planning") {
			const cancelBtn = this.buttonRow.createEl("button", { text: "Cancel" });
			// Stop planning and close right away; close() itself is blocked while planning
			cancelBtn.addEventListener("click", () => {
				this.abortController?.abort();
				this.finish();
				super.close();
			});

		} else if (this.state === "syncing") {
			const cancelBtn = this.buttonRow.createEl("button", { text: "Cancel" });
			// Abort the sync; catch block transitions state to cancelled, then user clicks Close
			cancelBtn.addEventListener("click", () => this.abortController?.abort());

		} else {
			// done, error, cancelled
			if (this.state === "error" && this.errorFullText) {
				// The dialog holds the headline and the short fix list; the full
				// story (endpoint, platform wording, all three ways out) is one
				// tap away in the clipboard — selecting text in a small window
				// on a phone is a chore.
				const copyBtn = this.buttonRow.createEl("button", {
					text: "Copy details",
				});
				copyBtn.addEventListener("click", () => this.copyErrorDetails());
			}

			const closeBtn = this.buttonRow.createEl("button", {
				text: "Close",
				cls: this.state === "done" ? "mod-cta" : "",
			});
			closeBtn.addEventListener("click", () => this.close());
		}
	}

	/** Copies the full error report and says so. */
	private async copyErrorDetails() {
		const ok = await copyText(this.errorFullText);
		new Notice(
			ok
				? "S3 Sync: error details copied to the clipboard."
				: "S3 Sync: could not copy — the error text is above.",
			4000
		);
	}

	private formatCounts(r: SyncResult): string {
		const parts: string[] = [];
		if (r.pulled) parts.push(`${r.pulled} downloaded`);
		if (r.pushed) parts.push(`${r.pushed} uploaded`);
		if (r.conflicts) parts.push(`${r.conflicts} conflicts`);
		if (r.deferredDeletions)
			parts.push(
				`${r.deferredDeletions} deletions deferred` +
					(this.background ? " (run Sync now to review)" : "")
			);
		if (r.errors.length) parts.push(`${r.errors.length} errors`);
		return parts.join(", ");
	}
}
