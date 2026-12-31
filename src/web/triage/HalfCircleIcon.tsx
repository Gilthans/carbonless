import type { Icon, OcticonProps } from "@primer/octicons-react";
import { forwardRef } from "react";

/** ◐, in the octicons' 16px style (they have none): a ring, half of it full. */
export const HalfCircleIcon: Icon = forwardRef<SVGSVGElement, OcticonProps>(
	({ size = 16, className }, ref) => (
		<svg
			ref={ref}
			aria-hidden
			viewBox="0 0 16 16"
			width={size}
			height={size}
			fill="currentColor"
			className={className}
		>
			<path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0Zm0 1.5a6.5 6.5 0 0 0 0 13Z" />
		</svg>
	),
);
