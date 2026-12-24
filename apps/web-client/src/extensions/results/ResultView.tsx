import { useMemo } from "react";
import type { RowData } from "../../components/table/types";
import "./ResultView.css";

export type ResultView = "Table" | "JSON";

interface ResultViewSwitchProps {
	view: ResultView;
	onChange: (view: ResultView) => void;
	disabled: boolean;
}

export function ResultViewSwitch({ view, onChange, disabled }: ResultViewSwitchProps) {
	return (
		<div className="result-view-switch" role="group" aria-label="Result view">
			{(["Table", "JSON"] as const).map((mode) => (
				<button
					key={mode}
					className="control-btn"
					aria-pressed={view === mode}
					title={mode === "JSON" ? "View current page as JSON" : "View as table"}
					disabled={disabled}
					onClick={() => onChange(mode)}
				>
					{mode}
				</button>
			))}
		</div>
	);
}

function jsonValue(_key: string, value: unknown) {
	if (typeof value !== "bigint") return value;
	// Keep IDs outside JavaScript's safe integer range exact when copied.
	const number = Number(value);
	return Number.isSafeInteger(number) ? number : value.toString();
}

export function JsonResults({ rows, fontSize }: { rows: RowData[]; fontSize: number }) {
	const json = useMemo(() => JSON.stringify(rows, jsonValue, 2), [rows]);
	return (
		<textarea
			className="cell-detail-textarea json-results"
			style={{ fontSize }}
			aria-label="Results as JSON"
			readOnly
			spellCheck={false}
			value={json}
		/>
	);
}
