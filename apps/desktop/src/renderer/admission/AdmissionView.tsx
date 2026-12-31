import { Button } from "@shared/components/ui/button";
import type { Ref } from "react";
import type { AdmissionStep } from "../../shared/admission-dialog";

interface Toggle {
	label: string;
	checked: boolean;
	onChange: (checked: boolean) => void;
}

interface AdmissionViewProps {
	page: Pick<AdmissionStep, "kind" | "title" | "target" | "detail" | "labels">;
	titleRef: Ref<HTMLHeadingElement>;
	options: AdmissionStep["options"];
	choice: string;
	onChange: (id: string) => void;
	checkbox?: Toggle;
	advanced?: Toggle & { detail: string };
	waiting: boolean;
	action: string;
	onConfirm?: () => void;
	onBack?: () => void;
	onCancel: () => void;
}

function Target({ target, labels }: { target: NonNullable<AdmissionStep["target"]>; labels: AdmissionStep["labels"] }) {
	return (
		<dl className="grid select-text grid-cols-[fit-content(30%)_minmax(0,1fr)] gap-x-4 gap-y-1.5 rounded-xl border border-border/60 bg-card/60 px-3.5 py-3 text-[12px] leading-5">
			{target.cwd && (
				<>
					<dt className="text-muted-foreground">{labels.project}</dt>
					<dd className="whitespace-pre-wrap">
						<bdi>{target.cwd}</bdi>
					</dd>
				</>
			)}
			<dt className="text-muted-foreground">{labels.model}</dt>
			<dd className="font-medium">
				<bdi>{target.model}</bdi>
			</dd>
			<dt className="text-muted-foreground">{labels.service}</dt>
			<dd className="font-mono">
				<bdi dir="ltr">{target.endpoint}</bdi>
			</dd>
		</dl>
	);
}

function CheckOption({ label, checked, onChange, detail }: Toggle & { detail?: string }) {
	return (
		<label className="flex items-start gap-2.5 py-1 leading-5">
			<input
				type="checkbox"
				className="mt-0.5 size-4 shrink-0 accent-primary focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-ring"
				checked={checked}
				aria-label={label}
				aria-describedby={detail ? "advanced-detail" : undefined}
				onChange={(event) => onChange(event.currentTarget.checked)}
			/>
			<span>
				{label}
				{detail && (
					<span id="advanced-detail" className="mt-1 block whitespace-pre-wrap text-[12px] text-muted-foreground">
						{detail}
					</span>
				)}
			</span>
		</label>
	);
}

export function AdmissionView({
	page: { kind, title, target, detail, labels },
	titleRef,
	options,
	choice,
	onChange,
	checkbox,
	advanced,
	waiting,
	action,
	onConfirm,
	onBack,
	onCancel,
}: AdmissionViewProps) {
	return (
		<dialog
			open
			aria-modal="true"
			aria-labelledby="admission-title"
			aria-describedby="admission-detail"
			className="relative m-0 flex h-screen w-full flex-col overflow-hidden bg-background p-0 font-sans text-[13px] text-foreground [overflow-wrap:anywhere]"
		>
			<div className="relative flex min-h-12 shrink-0 items-center gap-2 px-5 py-2 text-[12px] text-muted-foreground">
				<div className="drag-region absolute inset-0" />
				<span
					aria-hidden
					className={kind === "warning"
						? "icon-[solar--danger-triangle-linear] size-4 shrink-0 text-destructive"
						: "icon-[solar--shield-check-linear] size-4 shrink-0"}
				/>
				{labels.duration}
				<Button
					type="button"
					variant="ghost"
					size="icon-sm"
					className="no-drag relative ml-auto"
					aria-label={labels.cancel}
					onClick={onCancel}
				>
					<span aria-hidden className="icon-[solar--close-circle-linear] size-4" />
				</Button>
			</div>
			<div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 pt-1 pb-5">
				<h1 id="admission-title" ref={titleRef} tabIndex={-1} className="text-[20px] font-semibold leading-snug outline-none">
					{title}
				</h1>
				{target && <Target target={target} labels={labels} />}
				<p id="admission-detail" className="select-text whitespace-pre-wrap leading-5">{detail}</p>
				{kind !== "conversation" && (
					<fieldset disabled={waiting} className="min-w-0 space-y-2 disabled:opacity-60">
						<legend className="mb-2 font-medium">{labels.scope}</legend>
						<div className={kind === "project" ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-1.5" : "grid gap-1.5"}>
							{options.map((option) => (
								<label
									key={option.id}
									className="flex min-w-0 items-center gap-2.5 rounded-lg border border-border px-3 py-2 leading-5 hover:bg-accent/40 has-checked:border-primary/40 has-checked:bg-primary/10 has-focus-visible:outline-1 has-focus-visible:outline-offset-1 has-focus-visible:outline-ring"
								>
									<input
										type="radio"
										name="scope"
										value={option.id}
										checked={option.id === choice}
										className="size-3.5 shrink-0 accent-primary"
										onChange={() => onChange(option.id)}
									/>
									<bdi>{option.label}</bdi>
								</label>
							))}
						</div>
						{checkbox && <CheckOption {...checkbox} />}
						{advanced && <CheckOption {...advanced} />}
					</fieldset>
				)}
			</div>
			<output className="sr-only">{waiting ? labels.waiting : null}</output>
			<footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border/60 bg-muted/40 px-5 py-3.5 *:h-auto *:min-h-8 *:max-w-full *:whitespace-normal *:py-1 *:text-[13px]">
				{onBack && (
					<Button type="button" className="mr-auto" variant="ghost" disabled={waiting} onClick={onBack}>
						{labels.back}
					</Button>
				)}
				<Button type="button" variant="outline" onClick={onCancel}>
					{labels.cancel}
				</Button>
				<Button type="button" variant="primary" className="min-w-24" disabled={waiting || !onConfirm} onClick={onConfirm}>
					{waiting ? labels.waiting : action}
				</Button>
			</footer>
		</dialog>
	);
}
