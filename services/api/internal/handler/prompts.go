package handler

import (
	"net/http"
	"strings"

	"github.com/decisionbox-io/decisionbox/services/api/database"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// SeedProjectPrompts seeds a project with default prompts from a domain pack.
// Called on project creation. The pack is loaded from MongoDB by the caller.
func SeedProjectPrompts(project *models.Project, pack *models.DomainPack) {
	if pack == nil {
		return
	}

	category := project.Category

	// Build exploration prompt: base + category context
	exploration := pack.Prompts.Base.Exploration
	if catPrompts, ok := pack.Prompts.Categories[category]; ok {
		if catPrompts.ExplorationContext != "" {
			exploration = exploration + "\n\n" + catPrompts.ExplorationContext
		}
	}

	prompts := &models.ProjectPrompts{
		Exploration:     exploration,
		Recommendations: pack.Prompts.Base.Recommendations,
		BaseContext:     pack.Prompts.Base.BaseContext,
		AnalysisAreas:   make(map[string]models.AnalysisAreaConfig),
		// The pack's risk taxonomy, copied here with everything else it
		// seeds. This is the ONLY moment it can arrive: a project snapshots
		// its area configuration at creation and pack seeds are never
		// re-applied on upgrade, so a taxonomy missed here is one the project
		// can never acquire.
		RiskTaxonomy: pack.RiskTaxonomy,
	}

	// Seed base analysis areas
	for _, area := range pack.AnalysisAreas.Base {
		prompts.AnalysisAreas[area.ID] = models.AnalysisAreaConfig{
			Name:        area.Name,
			Description: area.Description,
			Keywords:    area.Keywords,
			Prompt:      area.Prompt,
			IsBase:      true,
			IsCustom:    false,
			Priority:    area.Priority,
			Enabled:     true,
			// The area's risk mapping and weight override, for the reason the
			// taxonomy above is carried.
			RiskCategories: area.RiskCategories,
			SeverityWeight: area.SeverityWeight,
		}
	}

	// Seed category-specific analysis areas
	if catAreas, ok := pack.AnalysisAreas.Categories[category]; ok {
		for _, area := range catAreas {
			prompts.AnalysisAreas[area.ID] = models.AnalysisAreaConfig{
				Name:           area.Name,
				Description:    area.Description,
				Keywords:       area.Keywords,
				Prompt:         area.Prompt,
				IsBase:         false,
				IsCustom:       false,
				Priority:       area.Priority,
				Enabled:        true,
				RiskCategories: area.RiskCategories,
				SeverityWeight: area.SeverityWeight,
			}
		}
	}

	project.Prompts = prompts
}

// GetPrompts returns the prompts for a project.
// GET /api/v1/projects/{id}/prompts
func GetPrompts(projectRepo database.ProjectRepo, domainPackRepo database.DomainPackRepo) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")

		p, err := projectRepo.GetByID(r.Context(), id)
		if err != nil || p == nil {
			writeError(w, http.StatusNotFound, "project not found")
			return
		}

		if p.Prompts == nil {
			// Seed prompts if not yet present (migration for old projects)
			pack, err := domainPackRepo.GetBySlug(r.Context(), p.Domain)
			if err == nil && pack != nil {
				// The project as read, so the write carries only the
				// prompts this path actually seeds. Without it this write
				// replays its copy of every other field — taken on a GET,
				// so arbitrarily old — over whatever landed in between.
				// Best-effort, as this whole seeding path is: the
				// response is the prompts the caller asked for, and they
				// are already in `p`.
				baseline, berr := database.CaptureProjectBaseline(p)
				if berr != nil {
					apilog.WithError(berr).Warn("failed to snapshot project before seeding prompts")
				} else {
					SeedProjectPrompts(p, pack)
					if err := projectRepo.UpdateProjectWrite(r.Context(), id, p, database.ProjectWriteOptions{
						Baseline: baseline,
					}); err != nil {
						apilog.WithError(err).Warn("failed to seed project prompts")
					}
				}
			}
		}

		writeJSON(w, http.StatusOK, p.Prompts)
	}
}

// UpdatePrompts updates the prompts for a project.
// PUT /api/v1/projects/{id}/prompts
func UpdatePrompts(projectRepo database.ProjectRepo) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")

		p, err := projectRepo.GetByID(r.Context(), id)
		if err != nil || p == nil {
			writeError(w, http.StatusNotFound, "project not found")
			return
		}

		var prompts models.ProjectPrompts
		if err := decodeJSON(r, &prompts); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
			return
		}

		// The risk configuration is checked here, because this is the route
		// the playbook page's weight editor writes through. The engine
		// IGNORES an illegal weight and an unknown category id, so accepting
		// them would store nothing wrong — it would just answer 200 to a
		// reviewer who typed 4.0 and then score the area at 1.0 forever. A
		// save that silently does nothing is worse than a rejected one.
		//
		// Before the baseline is taken: a refused request writes nothing, so
		// there is nothing to compare against.
		if issues := models.ProjectRiskConfigIssues(&prompts, p.CategoryWeights); len(issues) > 0 {
			writeError(w, http.StatusBadRequest, strings.Join(issues, "; "))
			return
		}

		// Update via project repo, carrying only the prompts — see the
		// seeding path above.
		baseline, berr := database.CaptureProjectBaseline(p)
		if berr != nil {
			writeError(w, http.StatusInternalServerError, "failed to update prompts: "+berr.Error())
			return
		}
		p.Prompts = &prompts
		if err := projectRepo.UpdateProjectWrite(r.Context(), id, p, database.ProjectWriteOptions{
			Baseline: baseline,
		}); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to update prompts: "+err.Error())
			return
		}

		writeJSON(w, http.StatusOK, prompts)
	}
}
