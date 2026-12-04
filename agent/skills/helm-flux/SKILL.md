---
name: helm-flux
description: Checklist for reviewing a Helm chart version bump in a Flux HelmRelease. Use when the diff changes spec.chart.spec.version of a HelmRelease, an OCIRepository tag for a chart, or another chart reference.
---

# Reviewing a Helm chart upgrade in a Flux repository

A chart bump changes two things at once: the chart (templates, values schema, defaults, CRDs) and usually the application version inside it. Review both.

## Where the notes are

- The chart's source repository. Read it from the HelmRepository or OCIRepository URL the HelmRelease points at, or from `sources` in the chart's `Chart.yaml`. Call `release_notes` with that repository. Chart repositories often tag several things; if the reply looks wrong, pass `tag_prefix`.
- `UPGRADING.md`, `Changelog.md` or the README's upgrade section in that repository, at the proposed tag.
- The application's own release notes, when the chart's notes say the application version moved across a minor or major release.

## What to compare

1. **Values the repository sets.** Read `spec.values` and `valuesFrom` of the HelmRelease. For each key, check it still exists with the same meaning in the new chart. Renamed and removed keys are the most common break. Compare against the new chart's `values.yaml` at the proposed tag.
2. **The harness's validation result.** If validation rendered the HelmRelease and failed, the error names the cause; a values key the chart no longer accepts is a confirmed incompatibility. If it passed, the chart renders with these values, which rules out schema rejections but not changed behaviour.
3. **Changed defaults.** A default the repository does not override changes silently. Look in the notes for "now defaults to", "default changed", "renamed".
4. **CRDs.** If the notes mention a CRD update, check how CRDs reach the cluster. Flux upgrades a chart's CRDs only when the HelmRelease sets `spec.upgrade.crds` to `Create` or `CreateReplace`, or when a separate CRD chart or Kustomization manages them. If neither is in the repository, say that the CRDs will not be upgraded and list the manual step. Check whether the repository defines custom resources of those kinds.
5. **Platform requirements.** A minimum Kubernetes version or a required API (Gateway API, cert-manager) can only be checked if the repository states the cluster version. If it does not, list it under `not_verified`.
6. **Persistent data.** Changes to PersistentVolumeClaims, StatefulSet `volumeClaimTemplates` or storage classes can need a manual migration. Say so when the notes mention one.
