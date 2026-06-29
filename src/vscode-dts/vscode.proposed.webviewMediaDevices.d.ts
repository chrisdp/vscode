/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

declare module 'vscode' {

	// https://github.com/microsoft/vscode/issues/250568

	/**
	 * A media input device class that an extension webview can request access to.
	 */
	export type WebviewMediaDevice = 'camera' | 'microphone';

	export interface WebviewOptions {
		/**
		 * The media input devices that the webview content is allowed to request access to
		 * via `navigator.mediaDevices.getUserMedia`.
		 *
		 * Defaults to `[]`, meaning the webview cannot access any media input devices (the
		 * current behavior). For an undeclared device, `getUserMedia` rejects with
		 * `NotAllowedError`.
		 *
		 * Declaring a device here only makes access *possible*; it does not grant it. The first
		 * `getUserMedia` call for a declared device triggers a one-time user consent prompt. The
		 * resulting grant is stored per extension and is revocable by the user. Until the user
		 * consents, `getUserMedia` continues to reject with `NotAllowedError`.
		 *
		 * Note that the user can also deny access at the operating-system level, in which case
		 * `getUserMedia` rejects regardless of this setting and the in-product grant.
		 */
		readonly mediaDevices?: readonly WebviewMediaDevice[];
	}
}
