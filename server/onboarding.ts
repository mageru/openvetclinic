import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Put } from '@nestjs/common';
import { z } from 'zod';
import { canAccessTour, CONTEXTUAL_HELP, ROLE_TOURS, type TourProgress } from '../shared/onboarding.js';
import { CurrentUser, RequirePermission, type AuthUser } from './auth.js';
import { audit, pool, transaction } from './db.js';
import { parse } from './validation.js';

const update = z.object({
  status: z.enum(['in_progress', 'completed', 'dismissed']),
  current_step_index: z.number().int().nonnegative(),
  completed_steps: z.array(z.number().int().nonnegative()).max(Math.max(...ROLE_TOURS.map(tour => tour.steps.length))),
}).strict();
const progressColumns = 'tour_id,status,current_step_index,completed_steps,started_at,completed_at,updated_at';
const userScope = (user: AuthUser) => [user.tenant_id, user.location_id, user.id];
const availableTours = (user: AuthUser) => ROLE_TOURS.filter(tour =>
  (['admin', 'manager'].includes(user.role) || tour.role === user.role) && canAccessTour(tour, user.permissions));

@Controller('onboarding')
export class OnboardingController {
  @Get('tours')
  async tours(@CurrentUser() user: AuthUser) {
    const tours = availableTours(user);
    const { rows: progress } = await pool.query<TourProgress>(`SELECT ${progressColumns}
      FROM identity.staff_tour_progress WHERE (tenant_id,location_id,staff_id)=($1,$2,$3) AND tour_id=ANY($4::text[])`,
    [...userScope(user), tours.map(tour => tour.id)]);
    return { tours, progress, contextual_help: CONTEXTUAL_HELP };
  }

  @Put('tours/:tourId/progress')
  save(@CurrentUser() user: AuthUser, @Param('tourId') tourId: string, @Body() body: unknown) {
    return this.persist(user, tourId, body);
  }

  @Post('tours/:tourId/reset')
  @HttpCode(200)
  reset(@CurrentUser() user: AuthUser, @Param('tourId') tourId: string) {
    return this.persist(user, tourId, { status: 'in_progress', current_step_index: 0, completed_steps: [] }, true);
  }

  private persist(user: AuthUser, tourId: string, body: unknown, reset = false) {
    const tour = availableTours(user).find(t => t.id === tourId);
    if (!tour) throw new NotFoundException('Tour not available.');
    const { status, current_step_index: index, completed_steps: completed } = parse(update, body);
    if (index >= tour.steps.length || completed.some((value, i) => value !== i) ||
        (status === 'completed' ? index !== tour.steps.length - 1 || completed.length !== tour.steps.length :
          index > completed.length || completed.length >= tour.steps.length)) {
      throw new BadRequestException('Tour step progress is invalid.');
    }
    const key = [...userScope(user), tourId];
    return transaction(async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key.join(':')]);
      const { rows: [prior] } = await db.query<{ status: TourProgress['status'] }>(`SELECT status FROM identity.staff_tour_progress
        WHERE (tenant_id,location_id,staff_id,tour_id)=($1,$2,$3,$4)`, key);
      if (prior?.status === 'completed' && status !== 'completed' && !reset) {
        throw new BadRequestException('Reset the completed tour before starting again.');
      }
      const { rows: [progress] } = await db.query<TourProgress>(`INSERT INTO identity.staff_tour_progress AS p
        (tenant_id,location_id,staff_id,tour_id,role,status,current_step_index,completed_steps,completed_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $6='completed' THEN now() END)
        ON CONFLICT (tenant_id,location_id,staff_id,tour_id) DO UPDATE SET role=EXCLUDED.role,
          status=EXCLUDED.status,current_step_index=EXCLUDED.current_step_index,completed_steps=EXCLUDED.completed_steps,
          updated_at=now(),started_at=CASE WHEN $9 THEN now() ELSE p.started_at END,
          completed_at=CASE WHEN EXCLUDED.status='completed' THEN COALESCE(p.completed_at,now()) END
        RETURNING ${progressColumns}`, [...key, tour.role, status, index, JSON.stringify(completed), reset]);
      if (status === 'completed' && prior?.status !== 'completed') {
        await audit(db, user.id, 'onboarding.tour.completed', user.id, { subjectType: 'staff', metadata: { tour_id: tourId } });
      }
      return progress;
    });
  }

  @Get('team-progress')
  @RequirePermission('staff.read')
  async teamProgress(@CurrentUser() user: AuthUser) {
    const { rows: staff } = await pool.query<import('../shared/onboarding.js').TeamOnboarding['staff'][number]>(`
      SELECT s.id,s.name,s.role,s.active,COALESCE(jsonb_agg(to_jsonb(p) - ARRAY['tenant_id','location_id','staff_id','role']
        ORDER BY p.tour_id) FILTER (WHERE p.tour_id IS NOT NULL),'[]'::jsonb) AS progress
      FROM identity.staff s LEFT JOIN identity.staff_tour_progress p
        ON (s.tenant_id,s.location_id,s.id)=(p.tenant_id,p.location_id,p.staff_id)
      WHERE (s.tenant_id,s.location_id)=($1,$2) GROUP BY s.tenant_id,s.location_id,s.id ORDER BY s.name,s.id`, userScope(user).slice(0, 2));
    const summary = { staff_count: 0, completed_count: 0, in_progress_count: 0, dismissed_count: 0, not_started_count: 0 };
    for (const member of staff.filter(s => s.active)) {
      const ownTour = ROLE_TOURS.find(tour => tour.role === member.role);
      const status = member.progress.find(tour => tour.tour_id === ownTour?.id)?.status ?? 'not_started';
      summary.staff_count++;
      summary[`${status}_count`]++;
    }
    return { summary, staff };
  }
}
