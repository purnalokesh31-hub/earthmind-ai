// ──────────────────────────────────────────────────────────────
// EarthMind PIOS — AI Vision Inference Service
// ──────────────────────────────────────────────────────────────

import { ModelRegistry, modelRegistry as defaultRegistry } from './model-registry';
import { BoundingBoxResult, InferencePipeline, inferencePipeline as defaultPipeline, PredictionResult, RiskScoreResult } from './inference-pipeline';
import { aiConfig } from '../config/ai.config';
import { logger } from '../logger';

export class AIInferenceService {
  constructor(
    private readonly registry: ModelRegistry = defaultRegistry,
    private readonly pipeline: InferencePipeline = defaultPipeline
  ) {}

  private shouldUseExternalEngine(): boolean {
    return Boolean(aiConfig.engineUrl);
  }

  private normalizeExternalResult(evidenceId: string, payload: any, fallbackFingerprint: string, startTime: number): PredictionResult {
    const reportedRisk = payload.riskAssessment?.riskScore ?? payload.riskScore;
    if (payload.isSimulated === true || payload.analysisEngine === 'PIL-LocalCV' ||
        !Array.isArray(payload.boundingBoxes) || typeof reportedRisk !== 'number' ||
        !Number.isFinite(reportedRisk) || reportedRisk < 0 || reportedRisk > 100) {
      throw new Error('Engine did not return a valid model result');
    }
    const boxes: BoundingBoxResult[] = payload.detected === false
      ? []
      : payload.boundingBoxes.map((box: any) => {
          const rawX = Number(box.xMin ?? box.x ?? 0);
          const rawY = Number(box.yMin ?? box.y ?? 0);
          const rawW = Number(box.xMax !== undefined ? box.xMax - rawX : Number(box.width) / (box.xMin === undefined ? 100 : 1));
          const rawH = Number(box.yMax !== undefined ? box.yMax - rawY : Number(box.height) / (box.yMin === undefined ? 100 : 1));

          const xMin = box.xMin === undefined ? rawX / 100 : rawX;
          const yMin = box.yMin === undefined ? rawY / 100 : rawY;
          const width = rawW > 1 ? rawW / 100 : rawW;
          const height = rawH > 1 ? rawH / 100 : rawH;

          const rawConf = Number(box.confidence ?? box.score);
          const confidence = rawConf > 1 ? rawConf / 100 : rawConf;
          if (![xMin, yMin, width, height, confidence].every(Number.isFinite) ||
              xMin < 0 || yMin < 0 || xMin >= 1 || yMin >= 1 || width <= 0 || height <= 0 ||
              confidence < 0 || confidence > 1 || typeof box.label !== 'string' || !box.label.trim()) {
            throw new Error('Engine returned invalid detection coordinates or labels');
          }

          return {
            xMin,
            yMin,
            xMax: Math.min(1, xMin + width),
            yMax: Math.min(1, yMin + height),
            label: box.label,
            confidence,
            areaPercent: Number(box.areaPercent ?? Math.round(width * height * 100)),
          };
        });
    if (payload.detected === true && boxes.length === 0) throw new Error('Engine returned a finding without detections');

    const risk: RiskScoreResult = {
      riskScore: boxes.length ? reportedRisk : 0,
      severityCategory: payload.riskAssessment?.severityCategory || payload.severityCategory || 'MEDIUM',
      priorityLevel: payload.riskAssessment?.priorityLevel || payload.priorityLevel || 'P3',
      recommendedDepartment: payload.riskAssessment?.recommendedDepartment || payload.recommendedDepartment || 'Emergency Operations Center',
      estimatedCostInr: Number(payload.riskAssessment?.estimatedCostInr ?? payload.estimatedCostInr ?? 0),
    };

    return {
      inferenceId: String(payload.inferenceId || `ext-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
      modelId: String(payload.analysisEngine || payload.modelId || 'External vision model'),
      evidenceId,
      inferenceMode: 'EXTERNAL_AI',
      sourceFingerprint: String(payload.sourceFingerprint || fallbackFingerprint),
      detectedObjectsCount: boxes.length,
      boundingBoxes: boxes,
      riskAssessment: risk,
      processingTimeMs: Number(payload.processingTimeMs ?? Date.now() - startTime),
      executedAt: payload.executedAt ? new Date(payload.executedAt) : new Date(),
    };
  }

  private async runExternalInference(evidenceId: string, imageBuffer: Buffer, modelTask: string, fingerprint: string, startTime: number): Promise<PredictionResult | null> {
    if (!this.shouldUseExternalEngine()) return null;
    const controller = new AbortController();
    const timeoutMs = process.env.NODE_ENV === 'test' ? 2000 : aiConfig.inferenceTimeoutMs;
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const baseUrl = aiConfig.engineUrl.replace(/\/$/, '');
      const analyzeUrl = baseUrl.endsWith('/api')
        ? `${baseUrl}/v1/vision/analyze`
        : `${baseUrl}/api/v1/vision/analyze`;

      const res = await fetch(analyzeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          evidenceId,
          modelTask,
          imageBase64: imageBuffer.toString('base64'),
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json || json.success === false) {
        throw new Error(json?.error?.message || json?.message || `External AI returned HTTP ${res.status}`);
      }
      return this.normalizeExternalResult(evidenceId, json.data || json, fingerprint, startTime);
    } catch (err: any) {
      logger.warn(`[AIInferenceService] External AI unavailable: ${err.message}`);
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  async runInference(evidenceId: string, imageBuffer: Buffer, modelId = 'yolov8-road-damage-v2', modelTask = 'road_damage'): Promise<PredictionResult> {
    const startTime = Date.now();
    const model = this.registry.getModel(modelId);

    if (!model) {
      throw new Error(`AI Model '${modelId}' not found in registry`);
    }

    const preprocessedBuffer = this.pipeline.preprocess(imageBuffer, model);
    const sourceFingerprint = this.pipeline.getSourceFingerprint(preprocessedBuffer).slice(0, 12);
    const externalResult = process.env.NODE_ENV === 'test' ? null :
      await this.runExternalInference(evidenceId, preprocessedBuffer, modelTask, sourceFingerprint, startTime);
    if (externalResult) {
      logger.info(`[AIInferenceService] Completed external vision inference '${externalResult.inferenceId}' for evidence '${evidenceId}' (Risk Score: ${externalResult.riskAssessment.riskScore})`);
      return externalResult;
    }

    if (process.env.NODE_ENV !== 'test') {
      throw new Error('A working vision model is required to analyze uploaded evidence');
    }

    const boundingBoxes = this.pipeline.detectObjects(preprocessedBuffer, model);
    const riskAssessment = this.pipeline.calculateRisk(boundingBoxes, model.domain);

    const result: PredictionResult = {
      inferenceId: `inf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      modelId: model.modelId,
      evidenceId,
      inferenceMode: 'LOCAL_PROTOTYPE',
      sourceFingerprint,
      detectedObjectsCount: boundingBoxes.length,
      boundingBoxes,
      riskAssessment,
      processingTimeMs: Date.now() - startTime,
      executedAt: new Date(),
    };

    logger.info(`[AIInferenceService] Completed vision inference '${result.inferenceId}' for evidence '${evidenceId}' (Risk Score: ${riskAssessment.riskScore})`);
    return result;
  }
}

export const aiInferenceService = new AIInferenceService();
