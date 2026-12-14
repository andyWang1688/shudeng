import { requireNativeView, requireOptionalNativeModule } from 'expo';
import type { NativeSyntheticEvent, ViewProps } from 'react-native';
import type { PdfResumePoint, StoredPdfPageRects } from '../../platform/library';
import type { PdfOutlineItem } from '../../platform/pdfNative';

export type PdfViewEvent = { readonly trace?: readonly [number, number, number] } & (
  | { readonly type: 'ready'; readonly pageCount: number; readonly outline: readonly PdfOutlineItem[] }
  | { readonly type: 'page'; readonly page: number; readonly pageCount: number; readonly pageHasText: boolean; readonly viewportProgress?: boolean }
  | { readonly type: 'progress'; readonly uri: string; readonly page: number; readonly pageCount: number; readonly resumePoint: PdfResumePoint }
  | (StoredPdfPageRects & { readonly type: 'selection'; readonly text: string })
  | (StoredPdfPageRects & { readonly type: 'selectionAction'; readonly action: 'highlight' | 'note' | 'ask' | 'cancel'; readonly text: string; readonly additionalPages?: readonly StoredPdfPageRects[] })
  | { readonly type: 'annotation'; readonly id: string }
  | { readonly type: 'navigation'; readonly operationId: string; readonly status: 'arrived' | 'failed'; readonly message?: string }
  | { readonly type: 'selectionCleared' | 'tap' }
  | { readonly type: 'error'; readonly message: string });

export type NativePdfSurfaceProps = ViewProps & {
  readonly uri: string;
  readonly page: number;
  readonly mode: 'auto' | 'paginated' | 'scrolled';
  readonly dark: boolean;
  readonly annotations: string;
  readonly resume?: string;
  readonly command: string;
  readonly traceRoute?: number;
  readonly onPdfEvent: (event: NativeSyntheticEvent<PdfViewEvent>) => void;
};

export const NativePdfSurface = requireOptionalNativeModule('ShudengPdf')
  ? requireNativeView<NativePdfSurfaceProps>('ShudengPdf', 'ShudengPdfView')
  : null;
