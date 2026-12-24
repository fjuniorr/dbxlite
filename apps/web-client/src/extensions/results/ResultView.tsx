import { type ReactNode, useMemo } from "react";
import type { RowData } from "../../components/table/types";
import { useSettingsStore } from "../../stores/settingsStore";
import { getDefaultTheme, getThemeById, type MonacoColors } from "../../themes";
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

function highlightJson(json: string, colors: MonacoColors) {
	// JSON.stringify puts the colon directly after each quoted key.
	const tokens = /"(?:\\.|[^"\\])*"|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
	const parts: ReactNode[] = [];
	let end = 0;
	for (const match of json.matchAll(tokens)) {
		const token = match[0];
		const start = match.index;
		parts.push(json.slice(end, start));
		end = start + token.length;
		let color = colors.number;
		if (token.startsWith('"')) {
			color = json[end] === ":" ? colors.function : colors.string;
		} else if (token === "null") {
			color = colors.type;
		} else if (token === "true" || token === "false") {
			color = colors.keyword;
		}
		parts.push(<span key={start} style={{ color }}>{token}</span>);
	}
	parts.push(json.slice(end));
	return parts;
}

export function JsonResults({ rows, fontSize }: { rows: RowData[]; fontSize: number }) {
	const themeId = useSettingsStore((s) => s.editorTheme);
	const colors = (getThemeById(themeId) ?? getDefaultTheme()).monaco;
	const content = useMemo(
		() => highlightJson(JSON.stringify(rows, jsonValue, 2), colors),
		[rows, colors],
	);

	return (
		<div
			className="json-results"
			style={{ fontSize }}
			role="textbox"
			aria-label="Results as JSON"
			aria-readonly="true"
			aria-multiline="true"
			tabIndex={0}
			onKeyDown={(event) => {
				if ((event.metaKey || event.ctrlKey) && event.key === "a") {
					event.preventDefault();
					window.getSelection()?.selectAllChildren(event.currentTarget);
				}
			}}
		>
			{content}
		</div>
	);
}
