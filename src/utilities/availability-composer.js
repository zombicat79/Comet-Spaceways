import Cookies from "js-cookie";
import { getTime, getYear, getMonth, getDate, getDay, getHours, getMinutes, addMonths, addDays, addHours, addMinutes, addSeconds, parse } from "date-fns";

import { convertDateString, formatTimeUnits, getTimeSummaryFromSeconds, pickFromNumberRange, pickRandomFromArray, pickUniquesFromArray } from "./utils";
import { readFlightCookies, writeFlightCookies } from "./cookie-checker";

// --- AUXILIARY FUNCTIONS ---

function getFlightsPerDate(routeInfo, date, hourFilter = false) {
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
    const flights = pickUniquesFromArray(routeInfo.flight_profiles, flightOccurrences);
    /* let flights;
    if (hourFilter) {
        flights = pickUniquesFromArray(routeInfo.flight_profiles, flightOccurrences).filter((flight) => {
            //, flight.departure_time.split(":")[0], flight.departure_time.split(":")[1]
            //new Date(date.getYear(), date.getMonth(), date.getDay())
            return new Date(date.getFullYear(), date.getMonth()+1, date.getDay(), Number(flight.departure_time.split(":")[0]), Number(flight.departure_time.split(":")[1])) > date;
        })
    } else {
        const flights = pickUniquesFromArray(routeInfo.flight_profiles, flightOccurrences);
    } */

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
    const segmentAvailability = await calculateAvailability(schedule, segment, null, null, true);
    const segmentChoice = segmentAvailability.departures ? pickRandomFromArray(segmentAvailability.departures) : null;
    if (!segmentChoice) {
        console.log('truncated');
        return 'truncated';
    }
    
    const segmentChoiceArrival = (securityMargin = false) => {
        let timeCalc = addMonths(segment.date, segmentChoice.duration.months);
        timeCalc = securityMargin ? addDays(timeCalc, segmentChoice.duration.days+1): addDays(timeCalc, segmentChoice.duration.days);
        timeCalc = addHours(timeCalc, segmentChoice.duration.hours);
        timeCalc = addMinutes(timeCalc, segmentChoice.duration.minutes);
        return timeCalc;
    };

    //console.log(timeCalc = timeCalc.getHours() < nextSegment.date.getHours() ? segmentChoiceArrival(true) : timeCalc);

    let nextSegmentAvailability = await calculateAvailability(schedule, {...nextSegment, date: segmentChoiceArrival()}, null, null, true);
    let nextSegmentChoice = nextSegmentAvailability.departures ? pickRandomFromArray(nextSegmentAvailability.departures) : null;
    let attempts = 10;
    while ((segmentChoiceArrival() > convertDateString(nextSegmentChoice.departure_date, nextSegmentChoice.departure_time)) && attempts > 0) {
        nextSegmentAvailability = await calculateAvailability(schedule, {...nextSegment, date: segmentChoiceArrival(true)}, null, null, true);
        nextSegmentChoice = nextSegmentAvailability.departures ? pickRandomFromArray(nextSegmentAvailability.departures) : null;
        attempts -= 1
    }
    if (!nextSegmentChoice) {
        console.log('truncated');
        return 'truncated';
    }
    console.log(segmentChoiceArrival())
    console.log(nextSegmentChoice)
    console.log(segmentChoiceArrival() > convertDateString(nextSegmentChoice.departure_date, nextSegmentChoice.departure_time));

    return { ...flightChaining, [`step${step}`]: segmentChoice, [`step${step+1}`]: nextSegmentChoice };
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

    async function buildConnectionAvailabilityDetails() {
        // No direct flight --> Search for indirect routings
        const alternateRoutings = determineAlternateRoutings(routeInfo.intermediate_ports);
        
        // Recursive availability calculation via intermediate ports
        if (alternateRoutings) {
            const connectionsPaths = alternateRoutings.map((routing) => {
                return buildConnectionPath(routing, origin, destination, date);
            })
            console.log(connectionsPaths)

            // ATTENTION: 'forEach' and 'map' methods do not await Promises. Use standard for loops instead
            for (const path of connectionsPaths) {
                let flightChaining = {};
                for (let i=0; i<path.length; i++) {
                    // Skip last iteration since there will be no more flight segments to thread
                    if (i === path.length-1) {
                        break;
                    }

                    const segment = path[i];
                    const nextSegment = path[i+1];
                    let threadingResult;
                    if (flightChaining[`step${i-1}`]) {
                        const previousArrivalDelta = convertDateString(flightChaining[`step${i-1}`].arrival_date, flightChaining[`step${i-1}`].arrival_time);
                        threadingResult = await threadSegment(schedule, {...segment, date: previousArrivalDelta}, i, {...flightChaining}, nextSegment);
                    } else {
                        threadingResult = await threadSegment(schedule, segment, i, {...flightChaining}, nextSegment);
                    }
                    flightChaining = threadingResult === 'truncated' ? flightChaining : {...threadingResult};
                }
                console.log(flightChaining)
            }
        }
    }

    if (!routeInfo.direct_flight && !routeInfo.intermediate_ports && !isConnection) {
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