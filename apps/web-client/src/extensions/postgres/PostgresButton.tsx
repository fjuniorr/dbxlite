import { useRef, useState } from "react";
import { DatabaseIcon, RefreshIcon, XIcon } from "../../components/Icons";
import type { ServerToolProps } from "../ServerTools";
import { listServices, type PostgresService, toggleService } from "./services";
import "./postgres.css";

export function PostgresButton({ disabled, onCatalogChange }: ServerToolProps) {
	const dialog = useRef<HTMLDialogElement>(null);
	const [services, setServices] = useState<PostgresService[]>([]);
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState("");

	async function refresh(service?: PostgresService) {
		setBusy(service?.name ?? "");
		setError("");
		try {
			if (service) {
				await toggleService(service);
				onCatalogChange(service.state === "available");
			}
			setServices(await listServices());
		} catch {
			if (!service) {
				setServices([]);
				setError("Could not read the PostgreSQL service file on the DuckDB server.");
			} else if (service.state === "available") {
				setError("Connection failed. Check the tunnel, PostgreSQL extension and local service settings.");
			} else {
				setError("Could not disconnect. Refresh the list and try again.");
			}
		} finally {
			setBusy(null);
		}
	}

	return (
		<>
			<button
				type="button"
				className="file-button pg-tool"
				aria-label="PostgreSQL connections"
				aria-haspopup="dialog"
				title="PostgreSQL connections"
				disabled={disabled}
				onClick={() => {
					dialog.current?.showModal();
					void refresh();
				}}
			>
				<DatabaseIcon size={16} />
				<span className="btn-label">PostgreSQL</span>
			</button>
			<dialog className="pg-services" ref={dialog} aria-labelledby="pg-title"
				onCancel={(event) => { if (busy !== null) event.preventDefault(); }}>
				<div className="pg-heading">
					<DatabaseIcon size={19} />
					<h2 id="pg-title">PostgreSQL</h2>
					<button type="button" className="file-button" aria-label="Refresh services and Explorer"
						title="Refresh services and Explorer"
						disabled={busy !== null} onClick={() => {
							void refresh();
							onCatalogChange(false);
						}}>
						<RefreshIcon size={16} />
					</button>
					<button type="button" className="file-button" aria-label="Close"
						disabled={busy !== null} onClick={() => dialog.current?.close()}>
						<XIcon size={16} />
					</button>
				</div>
				<div aria-live="polite">
					{busy === "" ? <p>Loading services…</p> : services.map((service) => {
						const connected = service.state === "connected";
						const conflict = service.state === "conflict";
						return (
							<div className="pg-service" key={service.name}>
								<div>
									<strong>{service.name}</strong>
									<span>{conflict ? "Name already in use" : connected ? "Attached · Read only" : "Read only"}</span>
								</div>
								<button type="button" disabled={busy !== null || conflict}
									className={connected ? "file-button" : "pg-connect"}
									onClick={() => void refresh(service)}>
									{busy === service.name ? (connected ? "Disconnecting…" : "Connecting…") : (connected ? "Disconnect" : "Connect")}
								</button>
							</div>
						);
					})}
					{!error && !services.length && busy === null && <p>No PostgreSQL services found.</p>}
					{error && <p role="alert">{error}</p>}
				</div>
				<p>Find connected databases in <b>Explorer → Attached Databases</b>.</p>
				<p>Add services in <code>~/.pg_service.conf</code> on the DuckDB server, then refresh this list.</p>
			</dialog>
		</>
	);
}
