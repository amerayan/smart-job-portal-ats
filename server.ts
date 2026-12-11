import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  requireAuth,
  requireRole,
  type AuthRequest,
} from './src/middleware/auth.ts';
import {
  createJob,
  createResumeForUser,
  deleteJobById,
  deleteResume,
  getDbUserByUid,
  getJobById,
  getPlatformAnalytics,
  getResumeById,
  listAllInterviews,
  listAllUsersAdmin,
  listApplicationsForCandidate,
  listApplicationsForRecruiter,
  listJobs,
  listResumesForUser,
  scheduleInterview,
  setPrimaryResume,
  submitApplication,
  syncOrRegisterUser,
  updateApplicationStatus,
  updateInterviewStatus,
  updateJobStatusOrDetails,
  updateUserProfile,
  updateUserRoleAdmin,
  withdrawCandidateApplication,
} from './src/db/queries.ts';
import { parseResumeText, scoreResumeAgainstJob } from './src/lib/ats-engine.ts';
import { extractTextFromUploadedFile } from './src/lib/file-parser.ts';
import { buildProjectSourceZip } from './src/lib/zip-builder.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.set('trust proxy', 1);
app.use(express.json({ limit: '6mb' }));

// Health check (does not probe DB at startup)
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'harborline-ats' });
});

app.get(['/api/export/source.zip', '/harborline-ats.zip'], (_req, res) => {
  try {
    const zipBuffer = buildProjectSourceZip(__dirname);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="harborline-ats.zip"',
    );
    res.setHeader('Content-Length', String(zipBuffer.length));
    res.send(zipBuffer);
  } catch (error) {
    console.error('Failed to build source zip:', error);
    res.status(500).json({ error: 'Failed to generate source archive.' });
  }
});

// ========================
// AUTH & USER PROFILE
// ========================

app.get('/api/auth/me', requireAuth, async (req: AuthRequest, res) => {
  try {
    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const name = req.user!.name ?? email.split('@')[0] ?? 'User';

    const user = await getDbUserByUid(uid);
    res.json({
      user,
      claims: { uid, email, name },
    });
  } catch (error) {
    console.error('Auth /me failed:', error);
    res.status(500).json({ error: 'Failed to load user profile.' });
  }
});

const registerSchema = z.object({
  fullName: z.string().min(2).max(120).optional(),
  requestedRole: z.enum(['candidate', 'recruiter']).optional(),
  headline: z.string().max(180).optional(),
  location: z.string().max(120).optional(),
  department: z.string().max(120).optional(),
});

app.post('/api/auth/sync', requireAuth, async (req: AuthRequest, res) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid profile payload.' });
      return;
    }

    const uid = req.user!.uid;
    const email = req.user!.email ?? '';
    const fallbackName = req.user!.name ?? email.split('@')[0] ?? 'User';

    const user = await syncOrRegisterUser({
      uid,
      email,
      fullName: parsed.data.fullName ?? fallbackName,
      requestedRole: parsed.data.requestedRole,
      headline: parsed.data.headline,
      location: parsed.data.location,
      department: parsed.data.department,
    });

    res.json({ user });
  } catch (error) {
    console.error('Auth sync failed:', error);
    res.status(500).json({ error: 'Failed to synchronize user profile.' });
  }
});

app.patch('/api/profile', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(404).json({ error: 'User profile not found.' });
      return;
    }
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid profile fields.' });
      return;
    }
    const updated = await updateUserProfile(req.dbUser.id, parsed.data);
    res.json({ user: updated });
  } catch (error) {
    console.error('Update profile failed:', error);
    res.status(500).json({ error: 'Failed to update profile.' });
  }
});

// ========================
// PUBLIC & RECRUITER JOBS
// ========================

app.get('/api/jobs', async (req, res) => {
  try {
    const includeAll = req.query.includeAll === 'true';
    const jobList = await listJobs(includeAll);
    res.json({ jobs: jobList });
  } catch (error) {
    console.error('Fetch jobs failed:', error);
    res.status(500).json({ error: 'Failed to load job requisitions.' });
  }
});

app.get('/api/jobs/:id', async (req, res) => {
  try {
    const jobId = Number.parseInt(req.params.id, 10);
    if (Number.isNaN(jobId)) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const job = await getJobById(jobId);
    if (!job) {
      res.status(404).json({ error: 'Job requisition not found.' });
      return;
    }
    res.json({ job });
  } catch (error) {
    console.error('Fetch job by ID failed:', error);
    res.status(500).json({ error: 'Failed to load job details.' });
  }
});

const jobSchema = z.object({
  title: z.string().min(3).max(160),
  department: z.string().min(2).max(100),
  location: z.string().min(2).max(120),
  workMode: z.enum(['Remote', 'Hybrid', 'On-site']),
  employmentType: z.enum(['Full-time', 'Contract', 'Internship']),
  salaryRange: z.string().min(2).max(100),
  minExperienceYears: z.number().int().min(0).max(30),
  requiredSkills: z.array(z.string().min(1).max(60)).min(1).max(25),
  preferredSkills: z.array(z.string().min(1).max(60)).max(25).default([]),
  educationRequirement: z.string().min(2).max(100).default("Bachelor's Degree"),
  description: z.string().min(20).max(5000),
  responsibilities: z.string().min(10).max(5000),
});

app.post(
  '/api/jobs',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const parsed = jobSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Please complete all required job fields.' });
        return;
      }
      const created = await createJob({
        recruiterId: req.dbUser!.id,
        ...parsed.data,
      });
      res.status(201).json({ job: created });
    } catch (error) {
      console.error('Create job failed:', error);
      res.status(500).json({ error: 'Failed to create job requisition.' });
    }
  },
);

const jobUpdateSchema = jobSchema.partial().extend({
  status: z.enum(['open', 'paused', 'closed']).optional(),
});

app.patch(
  '/api/jobs/:id',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const jobId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(jobId)) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }
      const parsed = jobUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid job update payload.' });
        return;
      }
      const updated = await updateJobStatusOrDetails(jobId, parsed.data);
      if (!updated) {
        res.status(404).json({ error: 'Job requisition not found.' });
        return;
      }
      res.json({ job: updated });
    } catch (error) {
      console.error('Update job failed:', error);
      res.status(500).json({ error: 'Failed to update job requisition.' });
    }
  },
);

app.delete(
  '/api/jobs/:id',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const jobId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(jobId)) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }
      const deleted = await deleteJobById(jobId);
      if (!deleted) {
        res.status(404).json({ error: 'Job requisition not found.' });
        return;
      }
      res.json({ deletedId: jobId });
    } catch (error) {
      console.error('Delete job failed:', error);
      res.status(500).json({ error: 'Failed to delete job requisition.' });
    }
  },
);

// ========================
// RESUMES & ATS PARSING
// ========================

app.get('/api/resumes', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.json({ resumes: [] });
      return;
    }
    const items = await listResumesForUser(req.dbUser.id);
    res.json({ resumes: items });
  } catch (error) {
    console.error('Fetch resumes failed:', error);
    res.status(500).json({ error: 'Failed to load resumes.' });
  }
});

const uploadResumeSchema = z.object({
  title: z.string().min(2).max(160),
  fileName: z.string().min(1).max(200).optional(),
  rawText: z.string().min(20).max(80000).optional(),
  fileBase64: z.string().max(6000000).optional(),
  isPrimary: z.boolean().default(true),
});

app.post('/api/resumes', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(403).json({ error: 'User profile not initialized.' });
      return;
    }
    const parsed = uploadResumeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid resume data.' });
      return;
    }

    let extractedText = parsed.data.rawText?.trim() ?? '';
    let fileType = 'text';
    const fileName = parsed.data.fileName?.trim() || `${parsed.data.title}.txt`;

    if (parsed.data.fileBase64) {
      const extracted = extractTextFromUploadedFile(
        fileName,
        parsed.data.fileBase64,
      );
      extractedText = extracted.text;
      fileType = extracted.fileType;
    }

    if (extractedText.length < 25) {
      res.status(400).json({
        error: 'Resume text is too short. Please provide full resume content.',
      });
      return;
    }

    const profile = parseResumeText(extractedText);

    const created = await createResumeForUser({
      userId: req.dbUser.id,
      title: parsed.data.title,
      fileName,
      fileType,
      rawText: extractedText,
      extractedSkills: profile.extractedSkills,
      yearsExperience: profile.yearsExperience,
      educationLevel: profile.educationLevel,
      isPrimary: parsed.data.isPrimary,
    });

    res.status(201).json({ resume: created, parsedProfile: profile });
  } catch (error) {
    console.error('Upload resume failed:', error);
    const message =
      error instanceof Error ? error.message : 'Failed to process resume.';
    res.status(400).json({ error: message });
  }
});

app.patch('/api/resumes/:id/primary', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(403).json({ error: 'User profile not initialized.' });
      return;
    }
    const resumeId = Number.parseInt(String(req.params.id), 10);
    if (Number.isNaN(resumeId)) {
      res.status(400).json({ error: 'Invalid resume ID.' });
      return;
    }
    const updated = await setPrimaryResume(req.dbUser.id, resumeId);
    if (!updated) {
      res.status(404).json({ error: 'Resume not found.' });
      return;
    }
    res.json({ resume: updated });
  } catch (error) {
    console.error('Set primary resume failed:', error);
    res.status(500).json({ error: 'Failed to update primary resume.' });
  }
});

app.delete('/api/resumes/:id', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(403).json({ error: 'User profile not initialized.' });
      return;
    }
    const resumeId = Number.parseInt(String(req.params.id), 10);
    if (Number.isNaN(resumeId)) {
      res.status(400).json({ error: 'Invalid resume ID.' });
      return;
    }
    const deleted = await deleteResume(req.dbUser.id, resumeId);
    if (!deleted) {
      res.status(404).json({ error: 'Resume not found.' });
      return;
    }
    res.json({ deletedId: resumeId });
  } catch (error) {
    console.error('Delete resume failed:', error);
    res.status(500).json({ error: 'Failed to delete resume.' });
  }
});

// ATS Pre-Flight Screening Preview
const atsPreviewSchema = z.object({
  jobId: z.number().int().positive(),
  resumeId: z.number().int().positive(),
});

app.post('/api/ats/preview', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(403).json({ error: 'User profile not initialized.' });
      return;
    }
    const parsed = atsPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid ATS check parameters.' });
      return;
    }
    const [job, resume] = await Promise.all([
      getJobById(parsed.data.jobId),
      getResumeById(parsed.data.resumeId),
    ]);
    if (!job || !resume || resume.userId !== req.dbUser.id) {
      res.status(404).json({ error: 'Job or resume not found.' });
      return;
    }

    const evaluation = scoreResumeAgainstJob(resume, job);
    res.json({ evaluation });
  } catch (error) {
    console.error('ATS preview failed:', error);
    res.status(500).json({ error: 'Failed to evaluate resume match.' });
  }
});

// ========================
// APPLICATIONS & PIPELINE
// ========================

const applySchema = z.object({
  jobId: z.number().int().positive(),
  resumeId: z.number().int().positive(),
  coverNote: z.string().max(2500).default(''),
});

app.post('/api/applications', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.status(403).json({ error: 'User profile not initialized.' });
      return;
    }
    const parsed = applySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid application submission.' });
      return;
    }
    const application = await submitApplication({
      jobId: parsed.data.jobId,
      candidateId: req.dbUser.id,
      resumeId: parsed.data.resumeId,
      coverNote: parsed.data.coverNote,
    });
    res.status(201).json({ application });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Failed to submit application.';
    const status = message.includes('already applied') ? 409 : 400;
    res.status(status).json({ error: message });
  }
});

app.get('/api/applications/mine', requireAuth, async (req: AuthRequest, res) => {
  try {
    if (!req.dbUser) {
      res.json({ applications: [] });
      return;
    }
    const items = await listApplicationsForCandidate(req.dbUser.id);
    res.json({ applications: items });
  } catch (error) {
    console.error('Fetch candidate applications failed:', error);
    res.status(500).json({ error: 'Failed to load your applications.' });
  }
});

app.post(
  '/api/applications/:id/withdraw',
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      if (!req.dbUser) {
        res.status(403).json({ error: 'User profile not initialized.' });
        return;
      }
      const applicationId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(applicationId)) {
        res.status(400).json({ error: 'Invalid application ID.' });
        return;
      }
      const updated = await withdrawCandidateApplication(
        applicationId,
        req.dbUser.id,
      );
      if (!updated) {
        res.status(404).json({ error: 'Application not found.' });
        return;
      }
      res.json({ application: updated });
    } catch (error) {
      console.error('Withdraw application failed:', error);
      res.status(500).json({ error: 'Failed to withdraw application.' });
    }
  },
);

app.get(
  '/api/recruiter/applications',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const rawJobId = req.query.jobId;
      const jobId =
        typeof rawJobId === 'string' && rawJobId.length > 0
          ? Number.parseInt(rawJobId, 10)
          : undefined;
      const items = await listApplicationsForRecruiter(
        jobId && !Number.isNaN(jobId) ? jobId : undefined,
      );
      res.json({ applications: items });
    } catch (error) {
      console.error('Fetch recruiter applications failed:', error);
      res.status(500).json({ error: 'Failed to load applicant pipeline.' });
    }
  },
);

const updateStageSchema = z.object({
  status: z.enum([
    'applied',
    'screening',
    'interview',
    'offer',
    'hired',
    'rejected',
  ]),
  recruiterNotes: z.string().max(4000).optional(),
});

app.patch(
  '/api/recruiter/applications/:id',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const applicationId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(applicationId)) {
        res.status(400).json({ error: 'Invalid application ID.' });
        return;
      }
      const parsed = updateStageSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid application stage update.' });
        return;
      }
      const updated = await updateApplicationStatus({
        applicationId,
        actorId: req.dbUser!.id,
        status: parsed.data.status,
        recruiterNotes: parsed.data.recruiterNotes,
      });
      if (!updated) {
        res.status(404).json({ error: 'Application not found.' });
        return;
      }
      res.json({ application: updated });
    } catch (error) {
      console.error('Update application stage failed:', error);
      res.status(500).json({ error: 'Failed to update application stage.' });
    }
  },
);

// ========================
// INTERVIEW SCHEDULING
// ========================

const interviewSchema = z.object({
  applicationId: z.number().int().positive(),
  roundTitle: z.string().min(2).max(160),
  interviewType: z.enum(['Video', 'Phone', 'On-site', 'Technical']),
  scheduledAt: z.string().min(8),
  durationMinutes: z.number().int().min(15).max(240).default(45),
  interviewerName: z.string().min(2).max(120),
  meetingLink: z.string().max(300).default(''),
  notes: z.string().max(2000).default(''),
});

app.post(
  '/api/interviews',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const parsed = interviewSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid interview schedule details.' });
        return;
      }
      const scheduledDate = new Date(parsed.data.scheduledAt);
      if (Number.isNaN(scheduledDate.getTime())) {
        res.status(400).json({ error: 'Invalid interview date/time.' });
        return;
      }
      const created = await scheduleInterview({
        applicationId: parsed.data.applicationId,
        scheduledById: req.dbUser!.id,
        roundTitle: parsed.data.roundTitle,
        interviewType: parsed.data.interviewType,
        scheduledAt: scheduledDate,
        durationMinutes: parsed.data.durationMinutes,
        interviewerName: parsed.data.interviewerName,
        meetingLink: parsed.data.meetingLink,
        notes: parsed.data.notes,
      });
      if (!created) {
        res.status(404).json({ error: 'Application not found.' });
        return;
      }
      res.status(201).json({ interview: created });
    } catch (error) {
      console.error('Schedule interview failed:', error);
      res.status(500).json({ error: 'Failed to schedule interview.' });
    }
  },
);

app.get(
  '/api/interviews',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (_req, res) => {
    try {
      const items = await listAllInterviews();
      res.json({ interviews: items });
    } catch (error) {
      console.error('List interviews failed:', error);
      res.status(500).json({ error: 'Failed to load interview schedule.' });
    }
  },
);

const interviewStatusSchema = z.object({
  status: z.enum(['scheduled', 'completed', 'cancelled']),
});

app.patch(
  '/api/interviews/:id',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (req: AuthRequest, res) => {
    try {
      const interviewId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(interviewId)) {
        res.status(400).json({ error: 'Invalid interview ID.' });
        return;
      }
      const parsed = interviewStatusSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid interview status.' });
        return;
      }
      const updated = await updateInterviewStatus(
        interviewId,
        parsed.data.status,
      );
      if (!updated) {
        res.status(404).json({ error: 'Interview not found.' });
        return;
      }
      res.json({ interview: updated });
    } catch (error) {
      console.error('Update interview failed:', error);
      res.status(500).json({ error: 'Failed to update interview status.' });
    }
  },
);

// ========================
// ADMIN & ANALYTICS
// ========================

app.get(
  '/api/analytics',
  requireAuth,
  requireRole(['recruiter', 'admin']),
  async (_req, res) => {
    try {
      const analytics = await getPlatformAnalytics();
      res.json(analytics);
    } catch (error) {
      console.error('Analytics fetch failed:', error);
      res.status(500).json({ error: 'Failed to load analytics.' });
    }
  },
);

app.get(
  '/api/admin/users',
  requireAuth,
  requireRole(['admin']),
  async (_req, res) => {
    try {
      const allUsers = await listAllUsersAdmin();
      res.json({ users: allUsers });
    } catch (error) {
      console.error('List users failed:', error);
      res.status(500).json({ error: 'Failed to load user directory.' });
    }
  },
);

const roleUpdateSchema = z.object({
  role: z.enum(['candidate', 'recruiter', 'admin']),
});

app.patch(
  '/api/admin/users/:id/role',
  requireAuth,
  requireRole(['admin']),
  async (req: AuthRequest, res) => {
    try {
      const targetUserId = Number.parseInt(String(req.params.id), 10);
      if (Number.isNaN(targetUserId)) {
        res.status(400).json({ error: 'Invalid user ID.' });
        return;
      }
      const parsed = roleUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid role value.' });
        return;
      }
      if (req.dbUser!.id === targetUserId && parsed.data.role !== 'admin') {
        res.status(400).json({
          error: 'You cannot demote your own active admin session.',
        });
        return;
      }
      const updated = await updateUserRoleAdmin(targetUserId, parsed.data.role);
      if (!updated) {
        res.status(404).json({ error: 'User not found.' });
        return;
      }
      res.json({ user: updated });
    } catch (error) {
      console.error('Role update failed:', error);
      res.status(500).json({ error: 'Failed to update user role.' });
    }
  },
);

// ========================
// VITE / STATIC SERVING
// ========================

async function startServer() {
  if (process.env['NODE_ENV'] !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Harborline ATS server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
