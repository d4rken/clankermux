import { Link } from "react-router";
import { cn } from "../lib/utils";
import { badgeVariants } from "./ui/badge";

/** The Request History chip on a request a voice session delegated. */
export function VoiceSessionChip({ sessionId }: { sessionId: string }) {
	return (
		<Link
			to={{ pathname: "/analytics", search: "?tab=voice" }}
			className={cn(
				badgeVariants({ variant: "outline" }),
				"text-xs hover:bg-accent",
			)}
			title={`Delegated by voice session ${sessionId}. Open Analytics › Voice.`}
		>
			Voice
		</Link>
	);
}
