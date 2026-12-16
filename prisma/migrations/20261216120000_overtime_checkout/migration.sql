-- Staff with overtime check out when the overtime ends.
-- workedMinutes: overtime actually worked, from 17:30 to the check-out and
-- never more than requested. NULL means the full requested time counts
-- (automatic check-out, admin-recorded overtime, and all earlier records).
ALTER TABLE "Overtime" ADD COLUMN "workedMinutes" INTEGER;
