/**
 * 文档解析 worker（安全终审 Wave 3 事件循环防线）。
 *
 * 独立线程内执行重型解析（pdfjs/mammoth/xlsx 解包），主线程事件循环不被
 * 300 页 PDF 的 CPU 密集解析阻塞。错误契约：AppError 序列化三元组回传，
 * 由主线程调度层原样复活——上游 OCR 降级等 code 驱动决策跨边界无损。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { parseDocumentInprocess } from './document-parser.js';
import { AppError } from '../errors.js';

interface WorkerInput {
  filename: string;
  mimeType: string;
  data: ArrayBuffer;
}

const input = workerData as WorkerInput;

void (async () => {
  try {
    const result = await parseDocumentInprocess({
      filename: input.filename,
      mimeType: input.mimeType,
      data: Buffer.from(input.data),
    });
    parentPort?.postMessage({ ok: true, result });
  } catch (error) {
    if (error instanceof AppError) {
      parentPort?.postMessage({ ok: false, error: { statusCode: error.statusCode, code: error.code, message: error.message } });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      parentPort?.postMessage({ ok: false, error: { statusCode: 422, code: 'DOCUMENT_PARSE_WORKER_ERROR', message } });
    }
  }
})();
