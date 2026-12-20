import Cookies from "js-cookie";
import { getTime, getYear, getMonth, getDate, getDay, getHours, getMinutes, addMonths, addDays, addHours, addMinutes, addSeconds, parse } from "date-fns";

import { formatTimeUnits, getTimeSummaryFromSeconds, pickFromNumberRange, pickRandomFromArray, pickUniquesFromArray } from "./utils";
import { readFlightCookies, writeFlightCookies } from "./cookie-checker";

// --- AUXILIARY FUNCTIONS ---

function getFlightsPerDate(routeInfo, date) {
    const { daily, weekly, monthly } = routeInfo.frequency;

    // Determine if there is flight availability for the selected departure month
    const targetedFlightMonth = getMonth(date);
    if (!(monthly.includes(targetedFlightMonth))) {
        return null;
    }

    // Determine if there is flight availability for the selected departure day of the week
    const targetedFlightDay = getDay(date);
    if (!(weekly.includes(targetedFlightDay))) {
        return null;
    }

    // Randomly select number of available flights for the selected date
    let potentialFlightOccurrences = [];
    for (let i = daily.min; i <= daily.max; i++) {
        potentialFlightOccurrences.push(i);
    }
    const flightOccurrences = pickRandomFromArray(potentialFlightOccurrences);
    
    // Randomly pick the exact selection of available flights
    const flights = pickUniquesFromArray(routeInfo.flight_profiles, flightOccurrences)

    // Return the selection ordered from earlier departure to later departure
    return flights.sort((a, b) => {
        if (a.order > b.order) return 1;
        if (a.order < b.order) return -1;
        return 0;
    });
}

function addCommonData(allFlights, origin, destination, departureDate) {
    const departureDay = getDate(departureDate);
    const departureMonth = getMonth(departureDate) + 1;
    const departureYear = getYear(departureDate);
    
    return allFlights.map((el) => {
        return { ...el, origin, destination, mode: 'direct', departure_date: `${departureDay}/${departureMonth}/${departureYear}` };
    })
}

function calculateFlightDurations(allFlights, durationInfo, departureDate) {
    return allFlights.map((el) => {
        const durationInSeconds = pickFromNumberRange(durationInfo.min.overall_seconds, durationInfo.max.overall_seconds);
        departureDate.setHours(el.departure_time.match(/\d+(?=:)/)[0]);
        departureDate.setMinutes(el.departure_time.match(/(?<=:)\d+/)[0]);
        const arrivalDate = getTime(addSeconds(departureDate, durationInSeconds));

        const arrivalDay = getDate(arrivalDate);
        const arrivalMonth = getMonth(arrivalDate) + 1;
        const arrivalYear = getYear(arrivalDate);
        const arrivalHour = getHours(arrivalDate);
        const arrivalMinute = getMinutes(arrivalDate);

        return { 
            ...el, 
            duration: getTimeSummaryFromSeconds(durationInSeconds), 
            arrival_date: `${arrivalDay}/${arrivalMonth}/${arrivalYear}`,
            arrival_time: `${formatTimeUnits(arrivalHour)}:${formatTimeUnits(arrivalMinute)}`
        };
    })
}

function calculateFlightPrices(allFlights, priceInfo) {
    return allFlights.map((el) => {
        const price = pickFromNumberRange(priceInfo.min, priceInfo.max);
        const decimals = pickRandomFromArray(priceInfo.rounding_options);

        return { ...el, price: `${price},${decimals}`};
    })
}

function determineVessels(allFlights, allVessels) {
    return allFlights.map((el) => {
        if (allVessels.length === 1) return { ...el, vessel: allVessels[0] };
        return { ...el, vessel: pickRandomFromArray(allVessels) };
    })
}

function determineOperators(allFlights, allOperators) {
    const csFillArray = new Array(allOperators?.length).fill("Comet Spaceways");
    
    return allFlights.map((el) => {
        if (!allOperators) return { ...el, operator: "Comet Spaceways" };
        return { ...el, operator: pickRandomFromArray(csFillArray.concat(allOperators).concat(csFillArray)) };
    })
}

function determineAlternateRoutings(alternatives) {
    const randomChance = pickRandomFromArray([true, false, true]);
    if (!randomChance) {
        return null;
    }

    let alternativesAmount = [];
    for (let i=1; i <= alternatives.length; i++) {
        alternativesAmount.push(i)
    }
    
    const routingsOccurrence = pickRandomFromArray(alternativesAmount);
    return pickUniquesFromArray(alternatives, routingsOccurrence)
}

// Check whether any of the listed outbound options makes it in time for the selected return trip
function checkSegmentsCoherence(outboundOptions, inboundSelection) {
    if (!outboundOptions) return [undefined];

    const coherentOptions = outboundOptions.filter((option) => {
        if (!inboundSelection) {
            return option
        } else {
            const optionParsedArrivalDate = parse(option.arrival_date, 'dd/MM/yyyy', new Date());
            return getTime(optionParsedArrivalDate) >= getTime(inboundSelection.date);
        }
    })
    return coherentOptions;
}

// --- CONNECTION ROUTE FUNCTIONS ---
function buildConnectionPath(alternateRouting, absoluteOrigin, absoluteDestination, date) {
    const connectionPath = [];
    
    // Initial segment
    if (alternateRouting.length !== 0) {
        connectionPath.push({ origin: absoluteOrigin, destination: alternateRouting[0], date});
    }
    // Intermediate segments
    if (alternateRouting.length > 1) {
        alternateRouting.forEach((routing, index) => {
            const flightSegment = {
                origin: routing,
                destination: alternateRouting[index+1] ? alternateRouting[index+1] : absoluteDestination,
                date
            }
            connectionPath.push(flightSegment);
        })
    }
    // Final segment
    if (alternateRouting.length === 1) {
        connectionPath.push({ origin: alternateRouting[alternateRouting.length-1], destination: absoluteDestination, date} );
    }
    
    return connectionPath;
}

async function threadSegment(schedule, segment, step, flightChaining, nextSegment = null) {
    const segmentDepartureAvailability = await getIntermediateFlights(schedule, segment);
    const segmentChoice = segmentDepartureAvailability ? pickRandomFromArray(segmentDepartureAvailability) : null;
    if (!segmentChoice) {
        console.log('truncated')
        return 'truncated';
    }
    console.log(segmentChoice)
    
    let nextSegmentAvailability;
    if (nextSegment) {
        const segmentChoiceArrival = (() => {
            let timeCalc;
            timeCalc = addMonths(segment.date, segmentChoice.duration.months);
            timeCalc = addDays(timeCalc, segmentChoice.duration.days);
            timeCalc = addHours(timeCalc, segmentChoice.duration.hours);
            timeCalc = addMinutes(timeCalc, segmentChoice.duration.minutes);
            return timeCalc;
        })();

        nextSegmentAvailability = await getIntermediateFlights(schedule, {...nextSegment, date: segmentChoiceArrival});
    }
    const nextSegmentChoice = nextSegmentAvailability ? pickRandomFromArray(nextSegmentAvailability) : null;
    if (!nextSegmentChoice) {
        console.log('truncated')
        return 'truncated';
    }
    console.log(nextSegmentChoice)

    if (step === 0) {
        return { ...flightChaining, [`step${step}`]: segmentChoice, [`step${step+1}`]: nextSegmentChoice };
    } else {
        return { ...flightChaining, [`step${step+1}`]: nextSegmentChoice };
    }
}

async function getIntermediateFlights(schedule, segment) {
    const { origin, destination, date } = segment;
    const compactDate = `${date.getDate()}-${date.getMonth()+1}-${date.getFullYear()}`;
    let intermediateAvailability;

    const dbFlights = await calculateAvailability(schedule, segment, null, null, true);
    intermediateAvailability = dbFlights.departures;

    /* const dbFlights = await calculateAvailability(schedule, segment, null, null, true);
    intermediateAvailability = dbFlights.departures; */

    /* if (!(readFlightCookies(`${origin}-${destination}-${compactDate}`))) {
        const dbFlights = await calculateAvailability(schedule, segment, null, null, true);
        intermediateAvailability.push(dbFlights.departures);
    } else {
        const inMemoryFlights = JSON.parse(localStorage.getItem(`${origin}-${destination}-${compactDate}`));
        intermediateAvailability.push(inMemoryFlights);
    } */

    if (intermediateAvailability) {
        return intermediateAvailability;
    } else {
        return null;
    }
}

// --- MASTER FUNCTION ---

async function calculateAvailability(schedule, departureObj, returnObj = null, prevOutput = null, isConnection = false) {
    const { origin, destination, date } = departureObj;
    const compactDate = `${date.getDate()}-${date.getMonth()+1}-${date.getFullYear()}`;
    const originRoutes = schedule.find(el => el.port === origin);
    const routeInfo = originRoutes.flight_schedule.find(el => el.destination_port === destination);

    let availabilityDetails = null;

    function buildAvailabilityDetails() {
        let lookupDate = date;
        while (!availabilityDetails && (lookupDate < addDays(date, 7))) {
            availabilityDetails = getFlightsPerDate(routeInfo, lookupDate);
            if (!availabilityDetails) {
                lookupDate = addDays(lookupDate, 1);
            }
        }

        if (availabilityDetails) {
            availabilityDetails = addCommonData([...availabilityDetails], origin, destination, lookupDate);
            availabilityDetails = calculateFlightDurations([...availabilityDetails], routeInfo.duration, lookupDate);
            availabilityDetails = calculateFlightPrices([...availabilityDetails], routeInfo.price);
            availabilityDetails = determineVessels([...availabilityDetails], routeInfo.vessels);
            availabilityDetails = determineOperators([...availabilityDetails], routeInfo.shared_operation);
        }
        /* if (routeInfo.intermediate_ports) {
            console.log(routeInfo.intermediate_ports);
            const alternateRoutings = determineAlternateRoutings(routeInfo.intermediate_ports);
            console.log(alternateRoutings);
        } */
    }

    function buildConnectionAvailabilityDetails() {
        // No direct flight --> Search for indirect routings
        const alternateRoutings = determineAlternateRoutings(routeInfo.intermediate_ports);
        
        // Recursive availability calculation via intermediate ports
        if (alternateRoutings) {
            const connectionsPaths = alternateRoutings.map((routing) => {
                return buildConnectionPath(routing, origin, destination, date);
            })
            console.log(connectionsPaths)
            connectionsPaths.forEach((path) => {
                let flightChaining = {};
                path.forEach((segment, index) => {
                    const nextSegment = path[index+1];
                    if (nextSegment) {
                        (async () => {
                            const threadingResult = await threadSegment(schedule, segment, index, {...flightChaining}, nextSegment);
                            flightChaining = threadingResult === 'truncated' ? flightChaining : threadingResult;
                            console.log(flightChaining)
                        })()
                    } else {
                        (async () => {
                            const threadingResult = await threadSegment(schedule, segment, index, {...flightChaining});
                            flightChaining = threadingResult === 'truncated' ? flightChaining : threadingResult;
                        })()
                    }
                });
            })
        }
    }

    if (!routeInfo.direct_flight && !routeInfo.intermediate_ports) {
        return null
    }
    else if (!routeInfo.direct_flight && routeInfo.intermediate_ports && !isConnection) {
        buildConnectionAvailabilityDetails();
        return "connections";
    } else {
        buildAvailabilityDetails();
    }

    let output;
    if (returnObj) {
        const segmentsCoherence = checkSegmentsCoherence(availabilityDetails, returnObj);
        let incoherenceInfo = []; 
        if (segmentsCoherence.length > 0) {
            incoherenceInfo.push({
                status: "incoherent", 
                reason: "All listed flights for the selected departure date arrive later than the selected return date", 
                returnDate: returnObj.date
            });
        }

        if (readFlightCookies(`${origin}-${destination}-${compactDate}`)) {
            segmentsCoherence.length > 0 && segmentsCoherence[0] !== undefined
            ? output = { departures: JSON.parse(localStorage.getItem(`${origin}-${destination}-${compactDate}`)), returns: incoherenceInfo }
            : output = { departures: JSON.parse(localStorage.getItem(`${origin}-${destination}-${compactDate}`)), returns: "pending" };
        } else {
            segmentsCoherence.length > 0 && segmentsCoherence[0] !== undefined
            ? output = { departures: availabilityDetails, returns: incoherenceInfo }
            : output = { departures: availabilityDetails, returns: "pending" };
        }
    } else if (prevOutput) {
        if (prevOutput.departures) {
            const { origin: prevOrigin, destination: prevDestination, departure_date } = prevOutput.departures[0];
            if (readFlightCookies(`${origin}-${destination}-${compactDate}`)) {
                output = { 
                    departures: prevOutput.departures, 
                    returns: JSON.parse(localStorage.getItem(`${origin}-${destination}-${compactDate}`)) 
                };
            } else if (readFlightCookies(`${prevOrigin}-${prevDestination}-${departure_date.replace(/\//g, "-")}`)) {
                output = { 
                    departures: JSON.parse(localStorage.getItem(`${prevOrigin}-${prevDestination}-${departure_date.replace(/\//g, "-")}`)), 
                    returns: availabilityDetails 
                };
            } else {
                output = { departures: prevOutput.departures, returns: availabilityDetails };
            }
        } else {
            if (readFlightCookies(`${origin}-${destination}-${compactDate}`)) {
                output = { 
                    departures: prevOutput.departures, 
                    returns: JSON.parse(localStorage.getItem(`${origin}-${destination}-${compactDate}`)) 
                };
            } else {
                output = { departures: prevOutput.departures, returns: availabilityDetails };
            }
        }
    } else  {
        output = { departures: availabilityDetails }
    }

    if (!Cookies.get(`${origin}-${destination}-${compactDate}`)) {
        writeFlightCookies(`${origin}-${destination}-${compactDate}`, JSON.stringify(availabilityDetails));
    }
    return output;
}

export default calculateAvailability;