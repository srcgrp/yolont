import type { JobSummary } from "../gitlab/client.js";

export interface DetPartial {
  score: number;
  available: boolean;
  note?: string;
}

export function scoreFromTestReport(summary: { total: number; success: number } | null): DetPartial {
  if (!summary) {
    return { score: 50, available: false, note: "No GitLab test report found on this pipeline — category excluded from scoring." };
  }
  const score = Math.round((summary.success / summary.total) * 100);
  return { score, available: true, note: `${summary.success}/${summary.total} tests passed.` };
}

/** Matches by substring against job names in this pipeline (rubric `source: job:<substring>`). */
export function scoreFromJob(jobs: JobSummary[], nameSubstring: string, minCoverage?: number): DetPartial {
  const job = jobs.find((j) => j.name.includes(nameSubstring));
  if (!job) {
    return { score: 50, available: false, note: `No job matching '${nameSubstring}' found on this pipeline — category excluded from scoring.` };
  }

  if (minCoverage != null && job.coverage != null) {
    const score = Math.max(0, Math.min(100, Math.round((job.coverage / minCoverage) * 100)));
    return { score, available: true, note: `Job '${job.name}' reported ${job.coverage}% coverage (target ${minCoverage}%).` };
  }

  if (job.status === "success") return { score: 100, available: true, note: `Job '${job.name}' passed.` };
  if (job.status === "failed") return { score: 0, available: true, note: `Job '${job.name}' failed.` };
  return { score: 50, available: false, note: `Job '${job.name}' status '${job.status}' — category excluded from scoring.` };
}
