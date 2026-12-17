import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { getTagIdByName, swapTag, getTaggerForProject, getProjectTags } from '../barbourabi/tags.js';
import { getTaggedProjects } from '../barbourabi/projects.js';
import { getUserById, describeUser } from '../barbourabi/users.js';
import { processProject } from './processProject.js';
import { findLeadByBarbourId } from '../pipedrive/leads.js';

// Since 14 Dec 2026 the sync logs in as WrekinAdmin, but Ben applies "Add to CRM".
// Barbour lets WrekinAdmin ADD "CRM" yet silently ignores its DELETE of Ben's
// "Add to CRM" (200, tag stays), so the swap half-completes and the project came
// back every morning — re-stamping owner + labels over any manual PD edits.
// A project is already done when it carries "CRM" AND its lead has the Tag-Sync
// label. "CRM" alone isn't enough: filterSync adds it too, and a filter lead Ben
// later tags "Add to CRM" must still be tag-processed once.
export function alreadyTagSynced({ projectTags, crmTagId, lead, tagSyncLabelId }) {
  if (!crmTagId || !tagSyncLabelId || !lead) return false;
  const hasCrm = (projectTags || []).some((t) => t.tag_id === crmTagId);
  return hasCrm && (lead.label_ids || []).includes(tagSyncLabelId);
}

async function checkAlreadyTagSynced(projectId, crmTagId) {
  try {
    const [projectTags, { lead }] = await Promise.all([
      getProjectTags(projectId),
      findLeadByBarbourId(String(projectId)),
    ]);
    return alreadyTagSynced({
      projectTags,
      crmTagId,
      lead,
      tagSyncLabelId: config.pipedrive.leadLabels.tagSync,
    });
  } catch (err) {
    // Can't tell — process as before rather than miss a newly tagged project.
    logger.warn(`[tagSync] already-synced check failed for project ${projectId}: ${err.message}`);
    return false;
  }
}

// Resolve the Barbour user who applied the "Add to CRM" tag → Pipedrive owner_id.
// Returns the default owner (with a warning) when the Barbour user isn't mapped.
async function resolveOwnerFromTagger(projectId, addTagId) {
  const barbourUserId = await getTaggerForProject(projectId, addTagId);
  if (barbourUserId == null) return config.pipedrive.defaultOwnerId;

  const mapped = config.pipedrive.ownerMap[String(barbourUserId)];
  if (mapped) return mapped;

  const user = await getUserById(barbourUserId).catch(() => null);
  logger.warn(
    `[tagSync] no Pipedrive owner mapped for Barbour user ${describeUser(user)} ` +
      `(user_id=${barbourUserId}) — falling back to default owner. ` +
      `Add "${barbourUserId}:<pipedriveUserId>" to PIPEDRIVE_OWNER_MAP to fix.`,
  );
  return config.pipedrive.defaultOwnerId;
}

export async function runTagSync() {
  const start = Date.now();
  const stats = { total: 0, created: 0, updated: 0, failed: 0 };

  const addTagName = config.barbourabi.addToCrmTagName;
  const crmTagName = config.barbourabi.crmTagName;
  logger.info(`[tagSync] starting — tag "${addTagName}" -> "${crmTagName}"`);

  const [addTagId, crmTagId] = await Promise.all([
    getTagIdByName(addTagName),
    getTagIdByName(crmTagName),
  ]);

  let projects = await getTaggedProjects(addTagId);
  if (config.maxProjectsPerSync > 0 && projects.length > config.maxProjectsPerSync) {
    logger.warn(
      `[tagSync] capping ${projects.length} → ${config.maxProjectsPerSync} (MAX_PROJECTS_PER_SYNC)`,
    );
    projects = projects.slice(0, config.maxProjectsPerSync);
  }
  stats.total = projects.length;
  logger.info(`[tagSync] ${projects.length} tagged projects to process`);

  for (const project of projects) {
    if (await checkAlreadyTagSynced(project.project_id, crmTagId)) {
      stats.alreadySynced = (stats.alreadySynced || 0) + 1;
      logger.info(
        `[tagSync] project ${project.project_id} already synced (has "${crmTagName}" + Tag-Sync lead) — ` +
          `skipping; "${addTagName}" is left on because this Barbour user can't remove it`,
      );
      continue;
    }
    try {
      const ownerId = await resolveOwnerFromTagger(project.project_id, addTagId);
      const result = await processProject(project, { ownerId, source: 'tag' });
      if (result.created) stats.created += 1;
      else if (result.skippedForDeal) stats.skippedForDeal = (stats.skippedForDeal || 0) + 1;
      else stats.updated += 1;

      try {
        await swapTag(project.project_id, addTagId, crmTagId);
      } catch (err) {
        logger.error(
          `[tagSync] processed project ${project.project_id} but failed to swap tag: ${err.message}`,
        );
      }
    } catch (err) {
      stats.failed += 1;
      logger.error(
        `[tagSync] project ${project.project_id} (${project.project_title}) failed: ${err.message}`,
      );
    }
  }

  const secs = ((Date.now() - start) / 1000).toFixed(1);
  logger.info(`[tagSync] finished in ${secs}s — ${JSON.stringify(stats)}`);
  return stats;
}
