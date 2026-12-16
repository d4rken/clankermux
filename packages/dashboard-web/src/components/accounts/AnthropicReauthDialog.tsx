import { useState } from "react";
import type { Account } from "../../api";
import { api } from "../../api";
import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { AccountIdentityPanel } from "./AccountIdentity";
import { AuthorizationHandoff } from "./AuthorizationHandoff";

interface AnthropicReauthDialogProps {
	account: Account | null;
	isOpen: boolean;
	onClose: () => void;
	onSuccess: () => void;
}

type Step = "idle" | "awaiting-code" | "submitting" | "complete" | "error";

export function AnthropicReauthDialog({
	account,
	isOpen,
	onClose,
	onSuccess,
}: AnthropicReauthDialogProps) {
	const [step, setStep] = useState<Step>("idle");
	const [authUrl, setAuthUrl] = useState("");
	const [sessionId, setSessionId] = useState("");
	const [code, setCode] = useState("");
	const [error, setError] = useState("");

	const handleStart = async () => {
		if (!account) return;
		setError("");
		// A retry must never leave the previous session's link on screen while
		// the new one is being fetched.
		setAuthUrl("");

		try {
			const result = await api.initAnthropicReauth(account.id);
			setAuthUrl(result.authUrl);
			setSessionId(result.sessionId);
			setStep("awaiting-code");
		} catch (err) {
			setStep("error");
			setError(
				err instanceof Error ? err.message : "Failed to start authentication",
			);
		}
	};

	const handleComplete = async () => {
		if (!sessionId || !code.trim()) return;
		setStep("submitting");
		setError("");

		try {
			await api.completeAnthropicReauth(sessionId, code.trim());
			setStep("complete");
			setTimeout(() => {
				onSuccess();
				handleClose();
			}, 1500);
		} catch (err) {
			setStep("error");
			setError(
				err instanceof Error
					? err.message
					: "Failed to complete authentication",
			);
		}
	};

	const handleClose = () => {
		setStep("idle");
		setAuthUrl("");
		setSessionId("");
		setCode("");
		setError("");
		onClose();
	};

	return (
		<Dialog open={isOpen} onOpenChange={(open) => !open && handleClose()}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Re-authenticate Anthropic Account</DialogTitle>
					{/* `asChild`: the identity block must live INSIDE the description so
					    Radix's `aria-describedby` announces it when the dialog opens, and
					    a description rendered as the default `<p>` cannot contain it. */}
					<DialogDescription asChild>
						<div className="space-y-item">
							<AccountIdentityPanel account={account} />
							<span className="block">
								All account metadata (usage stats, priority, settings) will be
								preserved.
							</span>
						</div>
					</DialogDescription>
				</DialogHeader>

				<div className="py-group">
					{step === "idle" && (
						<p className="text-sm text-muted-foreground">
							Click the button below to start the Anthropic OAuth flow. You will
							get an authorization link to open in the browser that is signed in
							to this account. After approving, paste the authorization code
							here.
						</p>
					)}

					{step === "awaiting-code" && (
						<div className="space-y-group">
							<p className="text-sm text-muted-foreground">
								Open the authorization link in the browser that is signed in to
								this account, or copy it there. After approving, copy the
								authorization code and paste it below.
							</p>
							{authUrl && <AuthorizationHandoff url={authUrl} />}
							<div className="space-y-item">
								<Label htmlFor="auth-code">Authorization Code</Label>
								<Input
									id="auth-code"
									autoComplete="off"
									autoCorrect="off"
									autoCapitalize="none"
									spellCheck={false}
									placeholder="Paste the authorization code here"
									value={code}
									onChange={(e) => setCode(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter" && code.trim()) {
											void handleComplete();
										}
									}}
								/>
							</div>
						</div>
					)}

					{step === "submitting" && (
						<p className="text-sm text-muted-foreground">
							Completing re-authentication...
						</p>
					)}

					{step === "complete" && (
						<p className="text-sm text-success-strong">
							Re-authentication successful! Tokens updated.
						</p>
					)}

					{step === "error" && (
						<div className="space-y-item">
							<p className="text-sm text-destructive-strong">{error}</p>
						</div>
					)}
				</div>

				<DialogFooter>
					{step === "idle" && (
						<Button onClick={handleStart}>Start Re-authentication</Button>
					)}
					{step === "awaiting-code" && (
						<Button onClick={handleComplete} disabled={!code.trim()}>
							Complete Re-authentication
						</Button>
					)}
					{step === "error" && <Button onClick={handleStart}>Try Again</Button>}
					<Button variant="outline" onClick={handleClose}>
						{step === "complete" ? "Close" : "Cancel"}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
