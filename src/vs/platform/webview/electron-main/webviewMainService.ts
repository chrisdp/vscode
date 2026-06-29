/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { BrowserWindow, dialog, WebContents, webContents, WebFrameMain } from 'electron';
import { Emitter } from '../../../base/common/event.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { localize } from '../../../nls.js';
import { FindInFrameOptions, FoundInFrameResult, IWebviewManagerService, WebviewWebContentsId, WebviewWindowId } from '../common/webviewManagerService.js';
import { WebviewProtocolProvider } from './webviewProtocolProvider.js';
import { IWindowsMainService } from '../../windows/electron-main/windows.js';
import { IFileService } from '../../files/common/files.js';

export class WebviewMainService extends Disposable implements IWebviewManagerService {

	declare readonly _serviceBrand: undefined;

	private readonly _onFoundInFrame = this._register(new Emitter<FoundInFrameResult>());
	public readonly onFoundInFrame = this._onFoundInFrame.event;

	/**
	 * Media input devices declared per webview, keyed by encoded webview origin (the
	 * `vscode-webview://<origin>` host). Written from the renderer via {@link setWebviewMediaDevices}.
	 * Proposed API: `webviewMediaDevices`.
	 */
	private readonly _mediaDeviceOrigins = new Map<string, { readonly extensionId: string; readonly devices: readonly string[] }>();

	/**
	 * Recorded user consent per extension id (`true` = allowed, `false` = denied). In-memory for the
	 * prototype; persisting and exposing a revoke UI is future work.
	 */
	private readonly _mediaDeviceGrants = new Map<string, boolean>();

	/** In-flight consent prompts, keyed by extension id, so concurrent requests share one dialog. */
	private readonly _pendingMediaPrompts = new Map<string, Promise<boolean>>();

	constructor(
		@IFileService fileService: IFileService,
		@IWindowsMainService private readonly windowsMainService: IWindowsMainService,
	) {
		super();
		this._register(new WebviewProtocolProvider(fileService));
	}

	public async setIgnoreMenuShortcuts(id: WebviewWebContentsId | WebviewWindowId, enabled: boolean): Promise<void> {
		let contents: WebContents | undefined;

		if (typeof (id as WebviewWindowId).windowId === 'number') {
			const { windowId } = (id as WebviewWindowId);
			const window = this.windowsMainService.getWindowById(windowId);
			if (!window?.win) {
				throw new Error(`Invalid windowId: ${windowId}`);
			}
			contents = window.win.webContents;
		} else {
			const { webContentsId } = (id as WebviewWebContentsId);
			contents = webContents.fromId(webContentsId);
			if (!contents) {
				throw new Error(`Invalid webContentsId: ${webContentsId}`);
			}
		}

		if (!contents.isDestroyed()) {
			contents.setIgnoreMenuShortcuts(enabled);
		}
	}

	public async findInFrame(windowId: WebviewWindowId, frameName: string, text: string, options: { findNext?: boolean; forward?: boolean }): Promise<void> {
		const initialFrame = this.getFrameByName(windowId, frameName);

		type WebFrameMainWithFindSupport = WebFrameMain & {
			findInFrame?(text: string, findOptions: FindInFrameOptions): void;
			on(event: 'found-in-frame', listener: Function): WebFrameMain;
			removeListener(event: 'found-in-frame', listener: Function): WebFrameMain;
		};
		const frame = initialFrame as unknown as WebFrameMainWithFindSupport;
		if (typeof frame.findInFrame === 'function') {
			frame.findInFrame(text, {
				findNext: options.findNext,
				forward: options.forward,
			});
			const foundInFrameHandler = (_: unknown, result: FoundInFrameResult) => {
				if (result.finalUpdate) {
					this._onFoundInFrame.fire(result);
					frame.removeListener('found-in-frame', foundInFrameHandler);
				}
			};
			frame.on('found-in-frame', foundInFrameHandler);
		}
	}

	public async stopFindInFrame(windowId: WebviewWindowId, frameName: string, options: { keepSelection?: boolean }): Promise<void> {
		const initialFrame = this.getFrameByName(windowId, frameName);

		type WebFrameMainWithFindSupport = WebFrameMain & {
			stopFindInFrame?(stopOption: 'keepSelection' | 'clearSelection'): void;
		};

		const frame = initialFrame as unknown as WebFrameMainWithFindSupport;
		if (typeof frame.stopFindInFrame === 'function') {
			frame.stopFindInFrame(options.keepSelection ? 'keepSelection' : 'clearSelection');
		}
	}

	public async setWebviewMediaDevices(origin: string, extensionId: string, devices: readonly string[]): Promise<void> {
		if (devices.length && extensionId) {
			this._mediaDeviceOrigins.set(origin, { extensionId, devices });
		} else {
			this._mediaDeviceOrigins.delete(origin);
		}
	}

	/**
	 * Synchronous gate for the permission *check* handler (Blink pre-checks / `permissions.query`):
	 * the webview at `requestingUrl` declared media access AND the user has already granted it. An
	 * undecided extension reports `false` here; the actual prompt happens in the async request
	 * handler via {@link resolveWebviewMediaPermission}. Main-process only (not on the channel).
	 */
	public isWebviewMediaAllowed(requestingUrl: string | undefined): boolean {
		const entry = this.mediaDeviceEntryFor(requestingUrl);
		return !!entry && this._mediaDeviceGrants.get(entry.extensionId) === true;
	}

	/**
	 * Async decision for the permission *request* handler (the actual `getUserMedia` grant). Resolves
	 * `false` for an undeclared webview; otherwise honors the recorded per-extension consent, prompting
	 * the user once on first use. Main-process only (not on the channel).
	 */
	public async resolveWebviewMediaPermission(requestingUrl: string | undefined, webContents: WebContents | null): Promise<boolean> {
		const entry = this.mediaDeviceEntryFor(requestingUrl);
		if (!entry) {
			return false;
		}

		const decided = this._mediaDeviceGrants.get(entry.extensionId);
		if (decided !== undefined) {
			return decided;
		}

		// Coalesce concurrent requests for the same extension onto a single prompt.
		let pending = this._pendingMediaPrompts.get(entry.extensionId);
		if (!pending) {
			pending = this.promptMediaConsent(entry.extensionId, entry.devices, webContents).then(granted => {
				this._mediaDeviceGrants.set(entry.extensionId, granted);
				this._pendingMediaPrompts.delete(entry.extensionId);
				return granted;
			}, err => {
				this._pendingMediaPrompts.delete(entry.extensionId);
				throw err;
			});
			this._pendingMediaPrompts.set(entry.extensionId, pending);
		}
		return pending;
	}

	private mediaDeviceEntryFor(requestingUrl: string | undefined): { readonly extensionId: string; readonly devices: readonly string[] } | undefined {
		if (!requestingUrl) {
			return undefined;
		}
		let host: string;
		try {
			host = new URL(requestingUrl).host;
		} catch {
			return undefined;
		}
		return this._mediaDeviceOrigins.get(host);
	}

	private async promptMediaConsent(extensionId: string, devices: readonly string[], webContents: WebContents | null): Promise<boolean> {
		const wantsCamera = devices.includes('camera');
		const wantsMicrophone = devices.includes('microphone');
		const deviceLabel = wantsCamera && wantsMicrophone
			? localize('webviewMedia.devices.cameraAndMicrophone', "camera and microphone")
			: wantsCamera
				? localize('webviewMedia.devices.camera', "camera")
				: localize('webviewMedia.devices.microphone', "microphone");

		const options = {
			type: 'none' as const,
			message: localize('webviewMedia.consent.message', "Allow the extension '{0}' to use your {1}?", extensionId, deviceLabel),
			detail: localize('webviewMedia.consent.detail', "The extension is requesting access to media input devices from within its webview."),
			buttons: [
				localize('webviewMedia.consent.allow', "Allow"),
				localize('webviewMedia.consent.deny', "Deny"),
			],
			defaultId: 1,
			cancelId: 1,
		};

		const window = webContents ? BrowserWindow.fromWebContents(webContents) : null;
		const { response } = window
			? await dialog.showMessageBox(window, options)
			: await dialog.showMessageBox(options);
		return response === 0;
	}

	private getFrameByName(windowId: WebviewWindowId, frameName: string): WebFrameMain {
		const window = this.windowsMainService.getWindowById(windowId.windowId);
		if (!window?.win) {
			throw new Error(`Invalid windowId: ${windowId}`);
		}
		const frame = window.win.webContents.mainFrame.framesInSubtree.find(frame => {
			return frame.name === frameName;
		});
		if (!frame) {
			throw new Error(`Unknown frame: ${frameName}`);
		}
		return frame;
	}
}
