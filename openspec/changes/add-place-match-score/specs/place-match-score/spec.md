## ADDED Requirements

### Requirement: Match score is computed from preferences and place data

The system SHALL compute a match score for a place by comparing the user's
answered preferences for the place's category against attributes read from the
place's own listing data. The score SHALL be expressed as an integer percentage
of the weighted preference facets the place satisfies.

#### Scenario: A restaurant matches an answered cuisine and price

- **WHEN** the user has selected Italian and Moderate price, and the place is tagged `cuisine=italian` with `price_level=2`
- **THEN** the match score SHALL be computed with cuisine compatibility 1.0 and price compatibility 1.0

#### Scenario: A related cuisine earns partial credit

- **WHEN** the user's only selected cuisine is Italian and the place is tagged `cuisine=pizza`
- **THEN** the cuisine facet SHALL score 0.5, because pizza and Italian share a cuisine family

#### Scenario: An unrelated cuisine is a miss

- **WHEN** the user's only selected cuisine is Italian and the place is tagged `cuisine=sushi`
- **THEN** the cuisine facet SHALL score 0 and the cuisine SHALL be listed among the place's gaps

### Requirement: A match score is withheld when the place cannot be judged

The system SHALL NOT display a match score unless at least three of the user's
configured preference facets can be evaluated for that place. Below that
threshold the surface SHALL render no match score element at all — no score
value, no placeholder pill, and no generic "no score" label — and SHALL NOT show
a low score in its place.

#### Scenario: A place with only one readable attribute

- **WHEN** a place carries only a `cuisine` tag and the user has answered cuisine, price and dietary preferences
- **THEN** no score badge SHALL be rendered for that place
- **AND** the match row, including any occasion selector, SHALL be omitted
- **AND** no placeholder text SHALL state that a score is unavailable

#### Scenario: A place with three readable attributes

- **WHEN** three or more configured facets can be evaluated
- **THEN** a score SHALL be shown, and the number of checkable preferences SHALL be reported alongside it

### Requirement: Unreadable attributes are excluded, never penalised

The system SHALL exclude preference facets the place cannot answer from both the
numerator and denominator of the score, and SHALL report how many of the user's
preferences could be checked.

#### Scenario: Missing price tag

- **WHEN** the user selected a price range and the place has no `price_level` tag
- **THEN** the price facet SHALL be treated as unknown and SHALL NOT reduce the score
- **AND** the breakdown SHALL mark that preference as not checkable

### Requirement: Occasions re-weight the same preferences

For restaurants, the system SHALL offer `everyday`, `quick bite`, `special occasion`
and `fun with a group`, and changing the selected occasion SHALL change the
weighting of the user's existing answers and MAY change the displayed score for
the same place.

#### Scenario: Same place, different occasion

- **WHEN** the user toggles from Everyday to Quick bite on a table-service restaurant whose counter service the user marked as required
- **THEN** the displayed score SHALL change to reflect the quick-bite weighting, and the badge SHALL name the active occasion

#### Scenario: Occasion-specific answers override everyday answers

- **WHEN** the user answers a facet inside a specific occasion
- **THEN** that answer SHALL be used for that occasion, and the Everyday answer SHALL continue to apply to facets the occasion does not set

### Requirement: Match score is shown wherever a place appears

The system SHALL display the match score on the map place sheet, the place detail
screen, and search result rows, for every category that supports scoring.

#### Scenario: Search result row

- **WHEN** a search result is a place in a scored category
- **THEN** the row SHALL show a compact match badge with the active occasion

#### Scenario: Unscored category

- **WHEN** the place's category does not support scoring, such as a pharmacy or an ATM
- **THEN** no match badge SHALL be rendered anywhere

### Requirement: Categories without a meaningful fit are not scored

The system SHALL limit scoring to restaurants, cafés, bars, hotels, gyms, parks
and grocery stores.

#### Scenario: Errand place

- **WHEN** the user views a parking lot, pharmacy or post office
- **THEN** no match score SHALL be shown, and no match preferences SHALL be requested for that category
