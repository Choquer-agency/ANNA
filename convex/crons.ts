import { cronJobs } from 'convex/server'
import { internal } from './_generated/api'

const crons = cronJobs()

crons.interval(
  'calculate user health scores',
  { hours: 6 },
  internal.adminHealth.calculateHealthScores
)

crons.interval('expire dictation audio', { hours: 1 }, internal.sessions.pruneExpiredAudio, {})

export default crons
