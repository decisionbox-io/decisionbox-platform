package models

import "time"

// WebSource is an outside page a finding or an answer rests on: found or read
// on the public web by the enterprise web tools. It is never the project's own
// data, and everything that shows one says so, with where and when it was
// read.
type WebSource struct {
	URL       string    `bson:"url" json:"url"`
	Title     string    `bson:"title,omitempty" json:"title,omitempty"`
	FetchedAt time.Time `bson:"fetched_at" json:"fetched_at"`
}
