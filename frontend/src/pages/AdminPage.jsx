import { ChevronLeft, ChevronRight, History } from 'lucide-react';
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PageHeader } from '../components/common/PageHeader.jsx';
import { LiveIndicator } from '../components/meals/LiveIndicator.jsx';
import { MealCard } from '../components/meals/MealCard.jsx';
import { MealPriceDialog } from '../components/meals/MealPriceDialog.jsx';
import { PlateSharingDialog } from '../components/meals/PlateSharingDialog.jsx';
import { PlateSummary } from '../components/meals/PlateSummary.jsx';
import { ReminderSettingsPanel } from '../components/reminders/ReminderSettingsPanel.jsx';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card.jsx';
import { Button } from '../components/ui/button.jsx';
import { ErrorState } from '../components/ui/ErrorState.jsx';
import { Skeleton } from '../components/ui/skeleton.jsx';
import { useAuth } from '../hooks/useAuth.js';
import { useDocumentTitle } from '../hooks/useDocumentTitle.js';
import { useMealDay } from '../hooks/useMealDay.js';
import { useMealHistory } from '../hooks/useMealHistory.js';
import { useOperationalStudents } from '../hooks/useOperationalStudents.js';
import { usePwa } from '../hooks/usePwa.js';
import { useSettlement } from '../hooks/useSettlement.js';
import { api } from '../lib/api.js';
import { getRoleLabel } from '../lib/constants.js';
import { addLogicalDays, formatIndiaTime, formatLogicalDate, isValidLogicalDate } from '../lib/logicalDate.js';
import { formatLogicalMonth } from '../lib/logicalMonth.js';
import { formatPaise } from '../lib/money.js';
import { resolveDayParticipants } from '../lib/operationalRoster.js';

export function AdminPage() {
  useDocumentTitle('Admin');
  const auth = useAuth();
  const { isOnline } = usePwa();
  const [searchParams] = useSearchParams();
  const [requestedDate, setRequestedDate] = useState(() => {
    const date = searchParams.get('date');
    return isValidLogicalDate(date) ? date : 'today';
  });
  const [pendingRows, setPendingRows] = useState({});
  const [saveMessage, setSaveMessage] = useState('');
  const [saveError, setSaveError] = useState('');
  const [sharingMealType, setSharingMealType] = useState(null);
  // A plate plan reset by a status change stays visible until the admin re-sets sharing or
  // dismisses it; later "saved" messages must not hide it (quick taps used to overwrite it).
  const [sharingReset, setSharingReset] = useState(null);
  const [pricingMealType, setPricingMealType] = useState(null);

  const mealDay = useMealDay(requestedDate);
  const studentRoster = useOperationalStudents({ includeArchived: true });
  const dayParticipants = resolveDayParticipants(mealDay.data, studentRoster.data);
  const displayedDate = mealDay.data?.date ?? '';
  const month = displayedDate ? displayedDate.slice(0, 7) : '';
  const settlement = useSettlement(month);
  const isMonthClosed = settlement.isClosed;
  const history = useMealHistory(displayedDate);

  const moveDate = (amount) => {
    if (displayedDate) {
      setRequestedDate(addLogicalDays(displayedDate, amount));
    }
  };

  const handleMealChange = async (mealType, memberId, status) => {
    if (isMonthClosed) {
      setSaveError('This month is closed. Reopen the month before editing meals.');
      return;
    }

    if (!isOnline) {
      setSaveError("You're offline. Meal changes cannot be saved until you reconnect.");
      return;
    }

    const rowId = `${mealType}:${memberId}`;
    const currentStatus = mealDay.data?.meals?.[mealType]?.[memberId];

    // Rows save independently; only a second tap on the same row waits.
    if (!displayedDate || currentStatus === status || Object.hasOwn(pendingRows, rowId)) {
      return;
    }

    setPendingRows((rows) => ({ ...rows, [rowId]: status }));
    setSaveMessage('');
    setSaveError('');

    try {
      const response = await api.patch(`/api/meals/${displayedDate}`, {
        mealType,
        memberId,
        status,
      });
      mealDay.applyServerData(response.data);

      if (response.planReviewRequired) {
        const mealLabel = mealType === 'morning' ? 'Morning' : 'Night';
        setSaveMessage(`${mealLabel}: attendance saved. Confirm the plate plan — the bill is unchanged until you do.`);
        setSharingReset(null);
        // A new eater on a shared plan: open the plan so the admin decides the plate count now.
        if (canConfigureSharing && !sharingMealType) setSharingMealType(mealType);
      } else if (response.allocationAdjusted) {
        const { physicalPlates, previousPhysicalPlates } = response.allocationAdjusted;
        const mealLabel = mealType === 'morning' ? 'Morning' : 'Night';
        setSaveMessage(physicalPlates === 0
          ? `${mealLabel}: nobody is eating now, so no plates are charged.`
          : `${mealLabel}: plate sharing kept — ${physicalPlates} plate${physicalPlates === 1 ? '' : 's'} now shared equally.`);
        // Only a forced drop in plates needs attention (more plates than people left).
        setSharingReset(physicalPlates > 0 && physicalPlates < previousPhysicalPlates
          ? { date: displayedDate, mealType, reduced: true, physicalPlates, previousPhysicalPlates } : null);
      } else if (response.allocationReset) {
        setSharingReset({ date: displayedDate, mealType });
        setSaveMessage('Meal change saved.');
      } else {
        setSaveMessage(
          response.changed ? 'Meal change saved.' : 'Meal schedule is already up to date.',
        );
      }
      history.refresh();
    } catch {
      setSaveError('Unable to save the meal change. Please try again.');
    } finally {
      setPendingRows((rows) => {
        const next = { ...rows };
        delete next[rowId];
        return next;
      });
    }
  };

  const canConfigureSharing = Boolean(
    mealDay.data?.permissions?.canConfigureAllocation && isOnline && !isMonthClosed,
  );
  const canConfigurePrice = Boolean(
    mealDay.data?.permissions?.canConfigurePrice && isOnline && !isMonthClosed,
  );

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Header section with Live status */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 border-b border-slate-200/80 dark:border-slate-800/80 pb-4">
        <PageHeader
          eyebrow={getRoleLabel(auth.role)}
          title="Meal management"
          description="Review any logical date and update meals and shared physical plates."
        />
        <div className="self-start sm:self-center">
          <LiveIndicator connected={mealDay.live} />
        </div>
      </div>

      {/* Date Selector Card */}
      <Card className="border-slate-200/90 dark:border-slate-800">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-4">
          <div>
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
              Selected date
            </span>
            <h2 className="text-base font-bold text-slate-900 dark:text-slate-100">
              {displayedDate
                ? formatLogicalDate(displayedDate, {
                    day: 'numeric',
                    month: 'short',
                    year: 'numeric',
                  })
                : 'Loading date...'}
            </h2>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={() => moveDate(-1)}
              disabled={!displayedDate}
              aria-label="Previous day"
            >
              <ChevronLeft className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs font-medium"
              onClick={() => setRequestedDate('today')}
            >
              Today
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8 w-8 p-0"
              onClick={() => moveDate(1)}
              disabled={!displayedDate}
              aria-label="Next day"
            >
              <ChevronRight className="h-4 w-4" />
            </Button>
            <input
              type="date"
              value={displayedDate}
              onChange={(event) => setRequestedDate(event.target.value)}
              className="h-8 rounded-sm border border-slate-200 bg-white px-2 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 ml-1 cursor-pointer"
              aria-label="Choose logical date"
            />
          </div>
        </CardHeader>
      </Card>

      {mealDay.loading && !mealDay.data && (
        <div className="space-y-4">
          <Skeleton className="h-44 w-full rounded-lg" />
          <Skeleton className="h-28 w-full rounded-lg" />
        </div>
      )}

      {mealDay.error && (
        <ErrorState
          title="Meals unavailable"
          message={mealDay.error}
          actionLabel="Try again"
          onAction={mealDay.refresh}
        />
      )}

      {studentRoster.error && (
        <ErrorState compact title="Student names unavailable" message={studentRoster.error}
          actionLabel="Try again" onAction={studentRoster.refresh} />
      )}

      {mealDay.data && (
        <>
          {!mealDay.data.permissions?.canEdit && auth.role === 'admin' && (
            <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 p-2.5 rounded-lg border border-amber-200/80 dark:border-amber-900/40">
              Admin can edit today&apos;s meals only. Historical dates remain view-only.
            </p>
          )}

          {!mealDay.data.saved && (
            <p className="text-xs text-slate-500 dark:text-slate-400 italic">
              Nothing entered yet
            </p>
          )}

          {saveError && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
              {saveError}
            </div>
          )}

          {['morning', 'night'].filter((type) => mealDay.data?.planReview?.[type]).map((type) => {
            const review = mealDay.data.planReview[type];
            const names = review.memberIds
              .map((id) => dayParticipants.find((student) => student.id === id)?.name ?? id).join(', ');
            return (
              <div
                key={`review-${type}`}
                role="alert"
                className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 sm:flex-row sm:items-center sm:justify-between dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200"
              >
                <span>
                  <strong>{type === 'morning' ? 'Morning' : 'Night'} plate plan needs review.</strong>{' '}
                  {review.reason === 'plan_dropped'
                    ? `${names} started eating again after the shared plan was removed. Each is billed a full plate until you confirm.`
                    : `${names} started eating but ${review.memberIds.length === 1 ? 'is' : 'are'} not on the shared plates, so ${review.memberIds.length === 1 ? 'is' : 'are'} not billed yet.`}
                  {' '}The month cannot be closed until this is confirmed.
                </span>
                {canConfigureSharing && (
                  <Button size="sm" className="shrink-0" onClick={() => setSharingMealType(type)}>Review plates</Button>
                )}
              </div>
            );
          })}

          {sharingReset && sharingReset.date === displayedDate && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 sm:flex-row sm:items-center sm:justify-between dark:border-amber-800/60 dark:bg-amber-950/40 dark:text-amber-200"
            >
              <span>
                <strong>{sharingReset.mealType === 'morning' ? 'Morning' : 'Night'} plate sharing changed.</strong>{' '}
                {sharingReset.reduced
                  ? `Fewer people are eating than before, so ${sharingReset.previousPhysicalPlates} plates became ${sharingReset.physicalPlates} (one plate per person at most).`
                  : 'Everyone now has their own plate.'}
              </span>
              <span className="flex shrink-0 gap-2">
                <Button size="sm" onClick={() => { setSharingMealType(sharingReset.mealType); setSharingReset(null); }}>
                  Set plate sharing
                </Button>
                <Button size="sm" variant="outline" onClick={() => setSharingReset(null)}>Dismiss</Button>
              </span>
            </div>
          )}

          {saveMessage && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-xs text-teal-800 dark:border-teal-900/50 dark:bg-teal-950/40 dark:text-teal-300"
            >
              {saveMessage}
            </div>
          )}

          {isMonthClosed && (
            <div
              role="status"
              className="rounded-lg border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-900 dark:border-amber-900/50 dark:bg-amber-950/30 dark:text-amber-200"
            >
              <strong>{formatLogicalMonth(month)} is closed.</strong>
              <p>Reopen the month before editing historical meals.</p>
            </div>
          )}

          {/* Morning and Night Meal Cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <MealCard
              participants={dayParticipants}
              mealType="morning"
              title="Morning"
              meals={mealDay.data.meals.morning}
              allocation={mealDay.data.allocations?.morning}
              allocationDetails={mealDay.data.allocationDetails?.morning}
              pricing={mealDay.data.pricing?.morning}
              editable={Boolean(mealDay.data.permissions.canEdit) && isOnline && !isMonthClosed}
              editableMemberIds={mealDay.data.permissions?.editableMemberIds}
              pendingRows={pendingRows}
              onChange={handleMealChange}
              canConfigureSharing={canConfigureSharing}
              onConfigureSharing={() => setSharingMealType('morning')}
              canConfigurePrice={canConfigurePrice}
              onConfigurePrice={() => setPricingMealType('morning')}
            />
            <MealCard
              participants={dayParticipants}
              mealType="night"
              title="Night"
              meals={mealDay.data.meals.night}
              allocation={mealDay.data.allocations?.night}
              allocationDetails={mealDay.data.allocationDetails?.night}
              pricing={mealDay.data.pricing?.night}
              editable={Boolean(mealDay.data.permissions.canEdit) && isOnline && !isMonthClosed}
              editableMemberIds={mealDay.data.permissions?.editableMemberIds}
              pendingRows={pendingRows}
              onChange={handleMealChange}
              canConfigureSharing={canConfigureSharing}
              onConfigureSharing={() => setSharingMealType('night')}
              canConfigurePrice={canConfigurePrice}
              onConfigurePrice={() => setPricingMealType('night')}
            />
          </div>

          {/* Physical Plate Summary */}
          <PlateSummary
            meals={mealDay.data.meals}
            allocations={mealDay.data.allocations}
            allocationDetails={mealDay.data.allocationDetails}
            label={`Plate count for ${displayedDate}`}
          />
        </>
      )}

      {sharingMealType && mealDay.data && (
        <PlateSharingDialog
          key={`${displayedDate}:${sharingMealType}`}
          date={displayedDate}
          mealType={sharingMealType}
          participants={dayParticipants}
          maxPhysicalPlates={mealDay.data.maxPhysicalPlates}
          effectivePricePaise={mealDay.data.pricing?.[sharingMealType]?.effectivePricePaise}
          expectedRevision={mealDay.data.revision}
          currentAllocation={mealDay.data.allocations?.[sharingMealType]}
          currentMeals={mealDay.data.meals?.[sharingMealType]}
          planReview={mealDay.data.planReview?.[sharingMealType] ?? null}
          onClose={() => setSharingMealType(null)}
          onConflict={mealDay.refresh}
          onSaved={(updatedMealDay, attendanceChanges = []) => {
            mealDay.applyServerData(updatedMealDay);
            const flipped = attendanceChanges.length
              ? ` Attendance updated: ${attendanceChanges.map(({ memberId: id, to }) => `${dayParticipants.find((student) => student.id === id)?.name ?? id} → ${to === 'taking' ? 'Taking' : 'Skip'}`).join(', ')}.`
              : '';
            setSaveMessage(`Plate sharing allocation saved.${flipped}`);
            history.refresh();
          }}
        />
      )}

      {pricingMealType && mealDay.data && (
        <MealPriceDialog
          open={Boolean(pricingMealType)}
          onOpenChange={(open) => {
            if (!open) setPricingMealType(null);
          }}
          date={displayedDate}
          mealType={pricingMealType}
          pricing={mealDay.data.pricing?.[pricingMealType]}
          onSavePrice={async ({ date, mealType, pricePaise, reason }) => {
            const response = await api.put(`/api/meals/${date}/${mealType}/price`, {
              pricePaise,
              reason,
            });
            mealDay.applyServerData(response.data);
            const mealLabel = mealType === 'morning' ? 'Morning' : 'Night';
            setSaveMessage(
              `${mealLabel} price updated to ${formatPaise(pricePaise)} for ${formatLogicalDate(date, { day: 'numeric', month: 'short' })}.`,
            );
            history.refresh();
          }}
          onResetPrice={async ({ date, mealType }) => {
            const response = await api.delete(`/api/meals/${date}/${mealType}/price`);
            mealDay.applyServerData(response.data);
            const mealLabel = mealType === 'morning' ? 'Morning' : 'Night';
            setSaveMessage(`${mealLabel} price reset to default.`);
            history.refresh();
          }}
        />
      )}

      {/* Recent Changes Audit Card */}
      <Card className="border-slate-200/90 dark:border-slate-800">
        <CardHeader className="flex flex-row items-center justify-between pb-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-slate-500" />
            <CardTitle className="text-base font-semibold text-slate-900 dark:text-slate-100">
              Recent changes
            </CardTitle>
          </div>
          <span className="text-xs text-slate-400">Audit trail</span>
        </CardHeader>

        <CardContent>
          {history.loading && history.allChanges.length === 0 ? (
            <div className="space-y-2">
              <Skeleton className="h-10 w-full rounded-md" />
              <Skeleton className="h-10 w-full rounded-md" />
            </div>
          ) : history.error ? (
            <ErrorState
              compact
              title="History unavailable"
              message={history.error}
              actionLabel="Try again"
              onAction={history.refresh}
            />
          ) : history.allChanges.length === 0 ? (
            <p className="text-xs text-slate-400 dark:text-slate-500 py-3 text-center">
              No changes recorded for this date.
            </p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
              {history.allChanges.map((item, index) => {
                if (item.type === 'allocation') {
                  const mealLabel = item.mealType === 'morning' ? 'Morning' : 'Night';
                  const actorLabel = getRoleLabel(item.actorRole);
                  let title;
                  let subtitle;

                  if (item.changeType === 'reset') {
                    title = `${mealLabel} shared allocation reset`;
                    subtitle =
                      item.reason || 'Reset to individual plates because participants changed.';
                  } else {
                    title = `${actorLabel} updated ${mealLabel} plate sharing`;
                    const fromPlates = item.from?.plates?.length ?? 'default';
                    const toPlates = item.to?.plates?.length ?? 'default';
                    subtitle = `${fromPlates} plates → ${toPlates} plates`;
                  }

                  return (
                    <div
                      key={`${item.changedAt}-alloc-${index}`}
                      className="py-2.5 flex items-start justify-between gap-3"
                    >
                      <div>
                        <strong className="font-semibold text-slate-900 dark:text-slate-100 block">
                          {title}
                        </strong>
                        <span className="text-slate-500 dark:text-slate-400">{subtitle}</span>
                      </div>
                      <time className="text-slate-400 shrink-0 text-[11px]" dateTime={item.changedAt}>
                        {formatIndiaTime(item.changedAt)}
                      </time>
                    </div>
                  );
                }

                if (item.type === 'price') {
                  const mealLabel = item.mealType === 'morning' ? 'Morning' : 'Night';
                  const actorLabel = getRoleLabel(item.actorRole);
                  let title;
                  let subtitle;

                  if (item.changeType === 'clear') {
                    title = `${mealLabel} price reset to default`;
                    subtitle = `Reset from ${formatPaise(item.fromPricePaise)} to standard default`;
                  } else {
                    title = `${actorLabel} adjusted ${mealLabel} price`;
                    const fromText = formatPaise(item.fromPricePaise);
                    const toText = formatPaise(item.toPricePaise);
                    subtitle = item.reason
                      ? `${fromText} → ${toText} · ${item.reason}`
                      : `${fromText} → ${toText}`;
                  }

                  return (
                    <div
                      key={`${item.changedAt}-price-${index}`}
                      className="py-2.5 flex items-start justify-between gap-3"
                    >
                      <div>
                        <strong className="font-semibold text-slate-900 dark:text-slate-100 block">
                          {title}
                        </strong>
                        <span className="text-slate-500 dark:text-slate-400">{subtitle}</span>
                      </div>
                      <time className="text-slate-400 shrink-0 text-[11px]" dateTime={item.changedAt}>
                        {formatIndiaTime(item.changedAt)}
                      </time>
                    </div>
                  );
                }

                // Status change item
                const memberName = studentRoster.data.find(student => student.id === item.memberId)?.name
                  ?? item.memberId;
                let actionDescription;
                if (item.actorRole === 'member' && item.actorMemberId) {
                  const actorName = studentRoster.data.find(student => student.id === item.actorMemberId)?.name
                    ?? item.actorMemberId;
                  if (item.actorMemberId === item.memberId) {
                    actionDescription = `${actorName} changed their ${item.mealType === 'morning' ? 'Morning' : 'Night'} meal`;
                  } else {
                    actionDescription = `${actorName} changed ${memberName}'s ${item.mealType === 'morning' ? 'Morning' : 'Night'} meal`;
                  }
                } else {
                  actionDescription = `${getRoleLabel(item.actorRole)} changed ${memberName}'s ${item.mealType === 'morning' ? 'Morning' : 'Night'} meal`;
                }

                return (
                  <div
                    key={`${item.changedAt}-${item.revision ?? index}`}
                    className="py-2.5 flex items-start justify-between gap-3"
                  >
                    <div>
                      <strong className="font-semibold text-slate-900 dark:text-slate-100 block">
                        {actionDescription}
                      </strong>
                      <span className="text-slate-500 dark:text-slate-400">
                        {item.from === 'taking' ? 'Taking' : 'Skip'}{' '}
                        <span aria-hidden="true">→</span>{' '}
                        {item.to === 'taking' ? 'Taking' : 'Skip'}
                      </span>
                    </div>
                    <time className="text-slate-400 shrink-0 text-[11px]" dateTime={item.changedAt}>
                      {formatIndiaTime(item.changedAt)}
                    </time>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Reminder Settings Panel */}
      <ReminderSettingsPanel editable={auth.role === 'superadmin'} />
    </div>
  );
}
