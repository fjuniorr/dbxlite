import { PostgresButton } from "./postgres/PostgresButton";

export interface ServerToolProps {
	disabled: boolean;
	onCatalogChange: (connected: boolean) => void;
}

export function ServerTools(props: ServerToolProps) {
	return <PostgresButton {...props} />;
}
