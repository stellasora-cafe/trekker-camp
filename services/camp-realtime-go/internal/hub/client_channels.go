// SPDX-FileCopyrightText: trekker-camp contributors
// SPDX-License-Identifier: AGPL-3.0-only

package hub

import (
	"encoding/json"
	"strings"
	"time"
)

type timelineOptions struct {
	WithRenotes *bool `json:"withRenotes"`
	WithReplies bool  `json:"withReplies"`
	WithFiles   bool  `json:"withFiles"`
}

// notesStream carries notes packed before applying viewer-specific rules. Only fully public
// local notes and their public local replies/renotes may cross the gateway.
type timelineNote struct {
	UserID, Visibility string
	ChannelID          *string
	IsHidden           bool
	FileIDs            []string
	Text               *string
	CW                 *string
	CreatedAt          string
	Poll               json.RawMessage
	User               *struct {
		ID                           string
		Host                         json.RawMessage
		RequireSigninToViewContents  bool
		MakeNotesHiddenBefore        *int64
		MakeNotesFollowersOnlyBefore *int64
	}
	Reply, Renote     *timelineNote
	ReplyID, RenoteID *string
	authors           []string
}

func (n *timelineNote) public(authors *[]string) bool {
	if n.UserID == "" || n.Visibility != "public" || n.ChannelID != nil || n.IsHidden ||
		n.User == nil || n.User.ID != n.UserID || string(n.User.Host) != "null" ||
		n.ageRestricted(n.User.MakeNotesHiddenBefore) || n.ageRestricted(n.User.MakeNotesFollowersOnlyBefore) ||
		(n.ReplyID != nil && n.Reply == nil) || (n.RenoteID != nil && n.Renote == nil) {
		return false
	}
	*authors = append(*authors, n.UserID)
	return (n.Reply == nil || n.Reply.public(authors)) && (n.Renote == nil || n.Renote.public(authors))
}

func (n *timelineNote) ageRestricted(cutoff *int64) bool {
	if cutoff == nil {
		return false
	}
	created, err := time.Parse(time.RFC3339Nano, n.CreatedAt)
	if err != nil {
		return true
	}
	if *cutoff <= 0 {
		return time.Since(created).Seconds() >= -float64(*cutoff)
	}
	return float64(created.UnixMilli()) <= float64(*cutoff)*1000
}

func (n *timelineNote) guestVisible() bool {
	return !n.User.RequireSigninToViewContents &&
		(n.Reply == nil || n.Reply.guestVisible()) && (n.Renote == nil || n.Renote.guestVisible())
}

func (n *timelineNote) allowed(c *Client, guestVisible bool) bool {
	opts := c.timeline
	if (c.identity.UserID == "" && !guestVisible) || (opts.WithFiles && len(n.FileIDs) == 0) {
		return false
	}
	if n.Reply != nil && !opts.WithReplies && n.UserID != c.identity.UserID && n.Reply.UserID != c.identity.UserID && n.Reply.UserID != n.UserID {
		return false
	}
	if n.Renote != nil && n.Text == nil && n.CW == nil && n.ReplyID == nil && len(n.FileIDs) == 0 &&
		(len(n.Poll) == 0 || string(n.Poll) == "null") &&
		((opts.WithRenotes != nil && !*opts.WithRenotes) || c.identity.renoteMuted[n.UserID]) {
		return false
	}
	for _, author := range n.authors {
		if c.identity.excluded[author] {
			return false
		}
	}
	return true
}

func clientChannel(c *Client, name string) string {
	switch name {
	case "localTimeline":
		if c.identity.CanLTL {
			return "localTimeline"
		}
	case "main":
		if c.identity.UserID != "" {
			return "mainStream:" + c.identity.UserID
		}
	}
	return ""
}

func allowedMainEvent(kind string) bool {
	// Room checks, note repacking, and Heartlink streams are handled by Node.
	switch kind {
	case "follow", "followed", "unfollow", "receiveFollowRequest", "meUpdated", "readAllNotifications",
		"notificationFlushed", "readAllAnnouncements", "announcementCreated", "myTokenRegenerated":
		return true
	}
	return false
}

func (h *Hub) clientEvent(channel, kind string, body json.RawMessage) {
	if h.auth == nil {
		return
	}
	switch channel {
	case "internal":
		h.internalEvent(kind, body)
	case "broadcast":
		if len(h.browserClients) != 0 {
			frame := textFrame(streamEvent{Type: kind, Body: body})
			for c := range h.browserClients {
				h.enqueueEncoded(c, frame)
			}
		}
	case "notesStream", "localTimeline":
		group := h.channels["localTimeline"]
		if len(group) == 0 || kind != "note" {
			return
		}
		var note timelineNote
		if json.Unmarshal(body, &note) != nil || !note.public(&note.authors) {
			return
		}
		guestVisible := note.guestVisible()
		for c, id := range group {
			if c.identity != nil && note.allowed(c, guestVisible) {
				h.enqueueEncoded(c, textFrame(channelMessage(id, kind, body)))
			}
		}
	default:
		if strings.HasPrefix(channel, "mainStream:") && allowedMainEvent(kind) {
			for c, id := range h.channels[channel] {
				if c.identity != nil {
					h.enqueueEncoded(c, textFrame(channelMessage(id, kind, body)))
				}
			}
		}
	}
}

func (h *Hub) internalEvent(kind string, body json.RawMessage) {
	var event struct {
		ID, UserID, SessionID, BlockeeID string
		Before, After                    *struct{ UgcVisibilityForVisitor string }
	}
	if json.Unmarshal(body, &event) != nil {
		return
	}
	user, session, terminal := event.ID, "", restartFrame
	switch kind {
	case "clientSessionRevoked":
		user, session, terminal = event.UserID, event.SessionID, revokedFrames
	case "userChangeSuspendedState", "userChangeDeletedState":
		if user == "" {
			user = event.UserID
		}
	case "userTokenRegenerated":
		if user != "" {
			h.auth.invalidate(user, "")
			for c := range h.byUser[user] {
				if c.identity.SessionID == "" {
					h.stop(c, restartFrame)
				}
			}
		}
		return
	case "blockingCreated", "blockingDeleted":
		user = event.BlockeeID
	case "userRoleAssigned", "userRoleUnassigned":
		user = event.UserID
	case "metaUpdated":
		if event.Before != nil && event.After != nil && event.Before.UgcVisibilityForVisitor == event.After.UgcVisibilityForVisitor {
			return
		}
		fallthrough
	case "policiesUpdated", "roleCreated", "roleDeleted", "roleUpdated":
		h.auth.invalidate("", "")
		for c := range h.browserClients {
			if c.identity.CanLTL {
				h.stop(c, restartFrame)
			}
		}
		return
	default:
		return
	}
	if user == "" {
		return
	}
	h.auth.invalidate(user, session)
	for c := range h.byUser[user] {
		if kind == "clientSessionRevoked" {
			if c.identity.SessionID != "" && (session == "" || c.identity.SessionID == session) {
				h.stop(c, terminal)
			}
		} else {
			h.stop(c, terminal)
		}
	}
}

func (h *Hub) RedisState(ready bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.auth == nil {
		return
	}
	h.auth.setReady(ready)
	if !ready {
		for c := range h.browserClients {
			h.stop(c, restartFrame)
		}
	}
}
