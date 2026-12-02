/**
 * Applies a meal day returned by the server to the dashboard. Plates, share units and costs
 * are taken from the server's calculation (allocations[type].cost), never recounted here,
 * so shared plates and price overrides display exactly what the bill will charge.
 */
export function applyServedMealDay(data, mealDay) {
  if (!data || !mealDay?.date || !mealDay.meals || mealDay.date !== data.today) return data;
  const shownRevision = data.meals?.revision;
  if (Number.isInteger(shownRevision) && Number.isInteger(mealDay.revision)
    && mealDay.revision < shownRevision) return data;

  const morning = mealDay.meals.morning ?? {};
  const night = mealDay.meals.night ?? {};
  const morningCost = mealDay.allocations?.morning?.cost;
  const nightCost = mealDay.allocations?.night?.cost;
  const memberCost = (cost, id) => cost?.members?.[id] ?? { shareUnits: 0, amountPaise: 0 };

  const members = (data.householdToday?.members ?? []).map((member) => {
    const m = memberCost(morningCost, member.memberId);
    const n = memberCost(nightCost, member.memberId);
    return {
      ...member,
      morning: morning[member.memberId] ?? member.morning,
      night: night[member.memberId] ?? member.night,
      morningShareUnits: m.shareUnits,
      nightShareUnits: n.shareUnits,
      totalShareUnits: m.shareUnits + n.shareUnits,
      morningCostPaise: m.amountPaise,
      nightCostPaise: n.amountPaise,
      totalCostPaise: m.amountPaise + n.amountPaise,
      plates: (m.shareUnits + n.shareUnits) / 6,
    };
  });

  const hero = data.personalHero;
  const personalHero = hero ? (() => {
    const m = memberCost(morningCost, hero.memberId);
    const n = memberCost(nightCost, hero.memberId);
    return {
      ...hero,
      morning: morning[hero.memberId] ?? hero.morning,
      night: night[hero.memberId] ?? hero.night,
      morningShareUnits: m.shareUnits,
      nightShareUnits: n.shareUnits,
      morningCostPaise: m.amountPaise,
      nightCostPaise: n.amountPaise,
      isMorningShared: m.shareUnits > 0 && m.shareUnits < 6,
      isNightShared: n.shareUnits > 0 && n.shareUnits < 6,
    };
  })() : null;

  const morningPlates = morningCost?.physicalPlates ?? data.householdToday?.morningPlates ?? 0;
  const nightPlates = nightCost?.physicalPlates ?? data.householdToday?.nightPlates ?? 0;
  const countTaking = (statuses) => Object.values(statuses).filter((status) => status === 'taking').length;

  return {
    ...data,
    meals: { ...data.meals, morning, night, revision: mealDay.revision ?? data.meals?.revision, saved: true },
    personalHero,
    householdToday: {
      ...data.householdToday,
      morningPlates,
      nightPlates,
      totalPlates: morningPlates + nightPlates,
      morningEating: countTaking(morning),
      nightEating: countTaking(night),
      totalEating: countTaking(morning) + countTaking(night),
      members,
    },
  };
}
