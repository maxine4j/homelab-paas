import { FileCode, GitBranch, GitFork, Pencil, Plus } from "lucide-react";
import { useState } from "react";
import { createPortal } from "react-dom";

import type { ServiceSourceDraft } from "../types.ts";
import { ServiceSourceDialog } from "./service-source-dialog.tsx";

export const ServiceSourcesEditor = ({
	rows,
	revision,
	readOnly,
	saving,
	onSave,
}: {
	rows: ServiceSourceDraft[];
	revision: string;
	readOnly: boolean;
	saving: boolean;
	onSave: (rows: ServiceSourceDraft[], revision: string) => Promise<boolean>;
}) => {
	const [editor, setEditor] = useState<{ rows: ServiceSourceDraft[]; index: number; revision: string }>();
	const editing = editor?.rows.at(editor.index);

	return (
		<div className='service-sources-editor'>
			<div className='service-sources-heading'>
				<h2 id='group-services'>Services</h2>
				{!readOnly && (
					<button type='button' onClick={() => setEditor({ rows, index: rows.length, revision })}>
						<Plus aria-hidden='true' /> Add service
					</button>
				)}
			</div>
			{rows.length === 0 && <p className='service-sources-empty'>No services configured.</p>}
			{rows.length > 0 && (
				<ul className='service-source-list'>
					{rows.map((row, index) => (
						<li className='service-source-card' key={row.serviceId}>
							<div className='service-source-title'>
								<h3>{row.serviceId}</h3>
								{!readOnly && (
									<button
										type='button'
										aria-label={`Edit ${row.serviceId}`}
										onClick={() => setEditor({ rows, index, revision })}
									>
										<Pencil aria-hidden='true' /> Edit
									</button>
								)}
							</div>
							<dl>
								<div>
									<dt>
										<GitFork aria-hidden='true' /> Repository
									</dt>
									<dd>
										<code>{row.remote}</code>
									</dd>
								</div>
								<div>
									<dt>
										<FileCode aria-hidden='true' /> Descriptor path
									</dt>
									<dd>
										<code>{row.descriptorPath}</code>
									</dd>
								</div>
								{row.branch && (
									<div>
										<dt>
											<GitBranch aria-hidden='true' /> Branch
										</dt>
										<dd>
											<code>{row.branch}</code>
										</dd>
									</div>
								)}
							</dl>
						</li>
					))}
				</ul>
			)}
			{editor
				&& createPortal(
					<ServiceSourceDialog
						source={editing}
						saving={saving}
						onClose={() => setEditor(undefined)}
						onSave={(draft) => {
							const next = editor.rows.slice();
							if (draft) next.splice(editor.index, editing ? 1 : 0, draft);
							else next.splice(editor.index, 1);
							return onSave(next, editor.revision);
						}}
					/>,
					document.body,
				)}
		</div>
	);
};
