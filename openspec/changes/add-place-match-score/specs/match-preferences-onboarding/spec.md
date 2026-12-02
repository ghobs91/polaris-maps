## ADDED Requirements

### Requirement: Match preferences are asked during first run

The system SHALL present a match-preference step during first-run onboarding,
after consent, regions and the Takeout import, and SHALL store the answers on
device without transmitting them.

#### Scenario: Default category

- **WHEN** the user reaches the match-preference step for the first time
- **THEN** restaurants SHALL be selected and their cuisine, price, dietary, payment and access questions SHALL be shown

#### Scenario: Adding another category

- **WHEN** the user selects Cafés in addition to Restaurants
- **THEN** the café questions SHALL appear and the answers already given for restaurants SHALL be preserved

#### Scenario: Skipping the step

- **WHEN** the user taps "Skip for now"
- **THEN** onboarding SHALL complete and the step SHALL be recorded as answered so it is not shown again

#### Scenario: Unselecting a category

- **WHEN** the user unselects a category
- **THEN** its questions SHALL be hidden, and answers already given SHALL be kept for later

### Requirement: Occasion preferences are collected for restaurants

The system SHALL collect per-occasion answers for the restaurant occasions,
alongside the everyday answers.

#### Scenario: Specifying an occasion

- **WHEN** the user selects the "Special occasion" occasion in the step
- **THEN** the occasion's own questions, such as reserving a table, SHALL appear
- **AND** the Everyday answers SHALL remain the default for questions the occasion does not ask

### Requirement: Preferences are editable after onboarding

The system SHALL provide a persistent editor reachable from Settings, listing each
scored category with how many preferences are set, and allowing per-occasion edits.

#### Scenario: Editing an occasion from Settings

- **WHEN** the user opens Restaurants in the editor and switches to "Fun with a group"
- **THEN** answers given there SHALL be stored for that occasion only and SHALL NOT overwrite the Everyday answers

#### Scenario: Copying everyday answers

- **WHEN** a non-everyday occasion has no answers yet
- **THEN** the editor SHALL offer to copy the everyday answers into that occasion

#### Scenario: Resetting

- **WHEN** the user resets match preferences
- **THEN** all stored answers and occasion selections SHALL be cleared and the category list SHALL show "Not set up"

### Requirement: Stored preferences tolerate catalog changes

The system SHALL validate stored answers against the current catalog whenever they
are read or written, discarding answers for retired facets, occasions or options
and ignoring unreadable stored data.

#### Scenario: Retired facet in storage

- **WHEN** stored preferences contain a facet that no longer exists
- **THEN** it SHALL be dropped on load without an error, and the remaining answers SHALL still apply
